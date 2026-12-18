/**
 * Reservations as leases, against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is
 * set (see lease-service.pg.spec.ts).
 */
import type http from 'http';
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { DeviceState } from '@xenon-device-management/core';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { createReservationRouter } from '../../src/routers/reservation.router';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import type { AllocatedSession } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { cleanDevices } from '../support/cleanDevices';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const ALICE = { orgId: ORG, actor: { type: 'user' as const, id: 'alice' } };

const ANDROID = { platformName: 'Android' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Reservations (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let leases: LeaseService;
  let reservations: ReservationManager;
  let sessions: LeasedSessionService;

  async function addDevice(udid: string): Promise<string> {
    const device = await db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        platform: 'android',
        sdk: '14',
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
    return device.id;
  }

  const stateOf = async (udid: string): Promise<string> =>
    (await db.device.findFirst({ where: { udid } })).lifecycleState;

  const failure = (promise: Promise<unknown>): Promise<string> =>
    promise.then(
      () => 'did not throw',
      (err) => err.message,
    );

  before(() => {
    testDb = createTestDb('reservation_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    leases = new LeaseService(db);
    reservations = new ReservationManager(leases, db);
    sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      // The Node always accepts: these tests are about ownership, not delivery.
      gateway: { sendCommand: async () => ({}) },
    });
  });

  it('holds a reserved device out of the general pool', async () => {
    await addDevice('a');
    const reservation = await reservations.reserve(ORG, 'a', 'alice', '1h', 'debugging login');
    expect(reservation).to.include({
      udid: 'a',
      reservedBy: 'alice',
      reservationReason: 'debugging login',
    });
    expect(reservation.reservedUntil).to.be.closeTo(Date.now() + 3_600_000, 10_000);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);

    expect((await sessions.create(ME, ANDROID)).status).to.equal('QUEUED');
    // Naming someone else's reservation is refused outright (see the REST tests below).
    expect(
      await failure(sessions.create(ME, { ...ANDROID, 'xenon:reservedBy': 'alice' })),
    ).to.equal('reservation belongs to another user');
    expect(await reservations.listReservations(ORG)).to.have.length(1);
  });

  it('names the holder, says when it began, and keeps both when the holder extends', async () => {
    await addDevice('a');
    const user = await db.user.create({ data: { email: 'riya@acme.dev', name: 'Riya Bose' } });
    await db.membership.create({
      data: { userId: user.id, organizationId: ORG, role: 'engineer' },
    });
    const first = await reservations.reserve(ORG, 'a', user.id, '1h', 'checkout crash');
    const [listed] = await reservations.listReservations(ORG);
    expect(listed).to.include({
      reservedBy: user.id,
      reservedByName: 'Riya Bose',
      reservationReason: 'checkout crash',
      version: '14',
    });
    expect(listed.reservedAt).to.be.closeTo(Date.now(), 10_000);

    await sleep(50);
    // Extending sends no reason: the note stays, the start stays, the end moves to now + 4 hours.
    const again = await reservations.reserve(ORG, 'a', user.id, '4h');
    expect(again.reservedAt).to.equal(first.reservedAt);
    expect(again.reservationReason).to.equal('checkout crash');
    expect(again.reservedUntil).to.be.closeTo(Date.now() + 4 * 3_600_000, 10_000);
    expect(
      await db.deviceLease.count({ where: { kind: 'RESERVATION', state: 'ACTIVE' } }),
    ).to.equal(1);
    // Someone else cannot extend it.
    expect(await failure(reservations.reserve(ORG, 'a', 'alice', '8h'))).to.contain(
      'already reserved',
    );
  });

  it('lets the holder run sessions, returning the device to RESERVED between them', async () => {
    await addDevice('a');
    await addDevice('free');
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    const mine = { ...ANDROID, 'xenon:reservedBy': 'alice' };

    // Their reserved device is preferred over a free one.
    const first = (await sessions.create(ALICE, mine)) as AllocatedSession;
    expect(first.device.udid).to.equal('a');
    expect(await stateOf('a')).to.equal(DeviceState.LEASED);

    await sessions.end(first.sessionId, ORG);
    // Wiped first (ADR-0013), then back with its holder, not in the pool.
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await cleanDevices(db);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);

    const second = (await sessions.create(ALICE, mine)) as AllocatedSession;
    expect(second.device.udid).to.equal('a');
    expect(BigInt(second.fencingToken) > BigInt(first.fencingToken)).to.equal(true);
    // A third request of theirs falls through to the general pool.
    expect(((await sessions.create(ALICE, mine)) as AllocatedSession).device.udid).to.equal('free');
  });

  it('the bootstrap key may name any reservation owner, as before identities (important 2)', async () => {
    await addDevice('a');
    await addDevice('free');
    // A legacy reservation made under a free-text name, as single-key CI did before upgrading.
    await reservations.reserve(ORG, 'a', 'ci-bot', '1h');
    const BOOTSTRAP = { orgId: ORG, actor: { type: 'bootstrap' as const, id: 'bootstrap' } };
    const ci = { ...ANDROID, 'xenon:reservedBy': 'ci-bot' };

    const first = (await sessions.create(BOOTSTRAP, ci)) as AllocatedSession;
    expect(first.device.udid).to.equal('a');
    await sessions.end(first.sessionId, ORG);
    await cleanDevices(db);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);

    // Without the capability the bootstrap key gets the general pool, not ci-bot's device.
    const plain = (await sessions.create(BOOTSTRAP, ANDROID)) as AllocatedSession;
    expect(plain.device.udid).to.equal('free');
    await sessions.end(plain.sessionId, ORG);

    // A user (or user key) naming someone else's reservation is still refused.
    expect(await failure(sessions.create(ME, ci))).to.equal('reservation belongs to another user');
  });

  it('releasing a reservation returns the device to everyone and serves the queue', async () => {
    await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    const waiting = await sessions.create(ME, ANDROID);
    await reservations.release(ORG, 'a', 'alice');
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    await sessions.dispatch();
    expect((await sessions.get(waiting.sessionId, ORG))!.status).to.equal('ALLOCATED');
    expect(await reservations.listReservations(ORG)).to.have.length(0);
  });

  it('an idle reservation that runs out frees the device', async () => {
    await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', 150);
    await sleep(350);
    expect(await reservations.sweepExpired()).to.equal(1);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    expect(await reservations.listReservations(ORG)).to.have.length(0);
  });

  it('a reservation that runs out mid-session does not interrupt the session', async () => {
    const id = await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', 200);
    const session = (await sessions.create(ALICE, {
      ...ANDROID,
      'xenon:reservedBy': 'alice',
    })) as AllocatedSession;
    await sleep(400);
    await reservations.sweepExpired();
    expect(await stateOf('a')).to.equal(DeviceState.LEASED);
    expect(await leases.isCurrent(id, BigInt(session.fencingToken))).to.equal(true);

    await sessions.end(session.sessionId, ORG);
    await cleanDevices(db);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('refuses a device that is in use, unknown, or reserved by someone else', async () => {
    await addDevice('a');
    await addDevice('b');
    await sessions.create(ME, { ...ANDROID, 'appium:udid': 'a' });
    expect(await failure(reservations.reserve(ORG, 'a', 'alice', '1h'))).to.equal(
      'Device a is busy (leased). Cannot reserve.',
    );
    expect(await failure(reservations.reserve(ORG, 'zzz', 'alice', '1h'))).to.equal(
      'Device not found: zzz',
    );

    await reservations.reserve(ORG, 'b', 'bob', '1h');
    expect(await failure(reservations.reserve(ORG, 'b', 'alice', '1h'))).to.match(
      /already reserved by bob until/,
    );
    expect(await failure(reservations.release(ORG, 'a', 'alice'))).to.equal(
      'Device a is not reserved',
    );
  });

  it('the same owner reserving again extends it and can change the reason', async () => {
    await addDevice('a');
    const first = await reservations.reserve(ORG, 'a', 'alice', 60_000, 'first');
    const again = await reservations.reserve(ORG, 'a', 'alice', '2h', 'second');
    expect(again.reservedUntil).to.be.greaterThan(first.reservedUntil + 3_600_000);
    expect(again.reservationReason).to.equal('second');
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);
  });

  it('gives a device to exactly one of several people reserving it at once', async () => {
    await addDevice('a');
    const users = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'];
    const results = await Promise.all(
      users.map((user) =>
        reservations.reserve(ORG, 'a', user, '1h').then(
          () => 'won',
          (e) => e.message,
        ),
      ),
    );
    expect(results.filter((r) => r === 'won')).to.have.length(1);
    const winner = users[results.indexOf('won')];
    for (const message of results.filter((r) => r !== 'won')) {
      expect(message).to.include(`already reserved by ${winner}`);
    }
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);
  });

  it("does not reserve, release or list another organisation's device", async () => {
    const ORG_B = 'org_b';
    await db.organization.upsert({
      where: { id: ORG_B },
      create: { id: ORG_B, name: 'Org B', slug: 'org-b' },
      update: {},
    });
    await addDevice('a');
    expect(await failure(reservations.reserve(ORG_B, 'a', 'bob', '1h'))).to.equal(
      'Device not found: a',
    );
    expect(await db.deviceLease.count()).to.equal(0);

    // Reserved in its own organisation, it is still "not found" (never "busy") to another.
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    expect(await failure(reservations.reserve(ORG_B, 'a', 'bob', '1h'))).to.equal(
      'Device not found: a',
    );
    expect(await failure(reservations.release(ORG_B, 'a', 'bob'))).to.equal('Device not found: a');
    expect(await reservations.listReservations(ORG_B)).to.deep.equal([]);
    expect(await reservations.listReservations(ORG)).to.have.length(1);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
  });

  it('releases exactly the reservation lease it is given, and a lease already ended is done', async () => {
    await addDevice('a');
    const held = await reservations.reserve(ORG, 'a', 'alice', '1h');
    expect(held.reservedBy).to.equal('alice');
    const [{ lease }] = await leases.listActive(ORG, 'RESERVATION', 'a', 'reservation');
    const asUser = (id: string, role: 'engineer' | 'org_admin') => ({
      orgId: ORG,
      actor: { type: 'user' as const, id },
      role,
      platformAdmin: false,
      scopes: 'all' as const,
      via: 'key' as const,
    });
    // Someone else's reservation is not theirs to end without devices:maintain.
    expect(
      await failure(reservations.releaseLease(ORG, lease.id, asUser('mallory', 'engineer'))),
    ).to.contain('devices:maintain');
    // Another organisation does not see the lease at all: nothing to do.
    await reservations.releaseLease('org_elsewhere', lease.id, asUser('alice', 'org_admin'));
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);

    await reservations.releaseLease(ORG, lease.id, asUser('alice', 'engineer'));
    expect(await stateOf('a')).to.not.equal(DeviceState.RESERVED);
    // Twice is fine, and never touches a reservation made since.
    await reservations.releaseLease(ORG, lease.id, asUser('alice', 'engineer'));
    await db.device.updateMany({
      data: { lifecycleState: DeviceState.AVAILABLE, cleanupId: null },
    });
    await reservations.reserve(ORG, 'a', 'bob', '1h');
    await reservations.releaseLease(ORG, lease.id, asUser('alice', 'engineer'));
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
  });

  it('a reserved device that was unplugged comes back RESERVED', async () => {
    await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    const registry = new DeviceRegistry(db);
    const node = { id: 'node-1', name: 'mac-1' };
    await registry.reconcile(node, []);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
    expect((await db.device.findFirst({ where: { udid: 'a' } })).connectionState).to.equal(
      'DISCONNECTED',
    );
    await registry.reconcile(node, [
      { udid: 'a', platform: 'android', os_version: '14', ready: true },
    ]);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
    expect((await sessions.create(ME, ANDROID)).status).to.equal('QUEUED');
  });

  describe('over REST, bound to the caller', () => {
    let keys: ApiKeyService;
    let app: express.Express;
    /** `app` served on 127.0.0.1 (see listenLocal). */
    let server: http.Server;
    const as = {} as Record<'alice' | 'alice2' | 'bob' | 'admin', Record<string, string>>;

    async function user(name: string, role: string): Promise<string> {
      const row = await db.user.create({
        data: { email: `${name}@example.test`, name, status: 'active' },
      });
      await db.membership.create({ data: { userId: row.id, organizationId: ORG, role } });
      return row.id;
    }
    async function keyFor(userId: string): Promise<Record<string, string>> {
      const { key } = await keys.create({
        orgId: ORG,
        owner: { type: 'user', id: userId },
        name: 'k',
        scopes: 'all',
      });
      return { 'X-Xenon-API-Key': key };
    }
    const reserve = (who: Record<string, string>, udid: string, body: object = {}) =>
      request(server)
        .post(`/xenon/api/reservation/${udid}/reserve`)
        .set(who)
        .send({ duration: '1h', ...body });
    const release = (who: Record<string, string>, udid: string) =>
      request(server).post(`/xenon/api/reservation/${udid}/release`).set(who).send({});
    const open = (who: Record<string, string>, capabilities: object) =>
      request(server)
        .post('/xenon/api/v1/sessions')
        .set(who)
        .send({ capabilities: { ...ANDROID, ...capabilities } });

    beforeEach(async () => {
      await db.apiKey.deleteMany();
      await db.membership.deleteMany();
      await db.user.deleteMany();
      keys = new ApiKeyService(db);
      const aliceId = await user('alice', 'engineer');
      as.alice = await keyFor(aliceId);
      as.alice2 = await keyFor(aliceId);
      as.bob = await keyFor(await user('bob', 'engineer'));
      as.admin = await keyFor(await user('admin', 'org_admin'));
      app = express();
      app.use(express.json());
      app.use(async (req, res, next) => {
        const principal = await keys.verify(String(req.header('X-Xenon-API-Key')));
        if (!principal) return void res.status(401).end();
        req.principal = principal;
        next();
      });
      app.use('/xenon/api/reservation', createReservationRouter(reservations));
      app.use('/xenon/api/v1/sessions', makeV1SessionRouter(sessions));
      server = await listenLocal(app);
      await addDevice('a');
    });

    it('owns the reservation as the caller, ignoring a reservedBy in the body', async () => {
      const aliceId = (await db.user.findFirst({ where: { name: 'alice' } })).id;
      const res = await reserve(as.alice, 'a', { reservedBy: 'mallory', reason: 'demo' }).expect(
        200,
      );
      expect(res.body.reservation.reservedBy).to.equal(aliceId);
      const [lease] = await db.deviceLease.findMany({ where: { state: 'ACTIVE' } });
      expect(lease.ownerId).to.equal(aliceId);
    });

    it('still needs a duration', async () => {
      await request(server)
        .post('/xenon/api/reservation/a/reserve')
        .set(as.alice)
        .send({ reservedBy: 'alice' })
        .expect(400);
      await reserve(as.alice, 'a', { duration: '3 days' }).expect(400);
    });

    it("gives the owner's key, with no capability, the reserved device", async () => {
      await addDevice('free');
      await reserve(as.alice, 'a').expect(200);
      const mine = await open(as.alice, {}).expect(201);
      expect(mine.body.device.udid).to.equal('a');
      // Someone else gets the general pool, never the reserved device.
      const theirs = await open(as.bob, {}).expect(201);
      expect(theirs.body.device.udid).to.equal('free');
    });

    it("refuses a session that names another user's reservation", async () => {
      const aliceId = (await db.user.findFirst({ where: { name: 'alice' } })).id;
      await reserve(as.alice, 'a').expect(200);
      const res = await open(as.bob, { 'xenon:reservedBy': aliceId }).expect(403);
      expect(res.body.error).to.equal('reservation belongs to another user');
      expect(await db.sessionRequest.count()).to.equal(0);
      // Naming your own is fine.
      await open(as.alice, { 'xenon:reservedBy': aliceId }).expect(201);
    });

    it("lets only a device maintainer release another user's reservation", async () => {
      await reserve(as.alice, 'a').expect(200);
      const refused = await release(as.bob, 'a').expect(403);
      expect(refused.body.error).to.match(/another user/);
      expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
      await release(as.admin, 'a').expect(200);
      expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);

      await reserve(as.bob, 'a').expect(200);
      await release(as.bob, 'a').expect(200);
    });

    it('shares one reservation between two keys of the same user', async () => {
      await reserve(as.alice, 'a').expect(200);
      // The second key extends it, rather than finding it "already reserved".
      await reserve(as.alice2, 'a', { reason: 'again' }).expect(200);
      expect((await open(as.alice2, {}).expect(201)).body.device.udid).to.equal('a');
      await reserve(as.bob, 'a').expect(409);
      await release(as.alice2, 'a').expect(200);
    });

    it('keeps the REST contract of /xenon/api/reservation', async () => {
      const aliceId = (await db.user.findFirst({ where: { name: 'alice' } })).id;
      const reserved = await reserve(as.alice, 'a', { reason: 'demo' }).expect(200);
      expect(reserved.body.reservation).to.include({
        udid: 'a',
        reservedBy: aliceId,
        reservationReason: 'demo',
      });
      expect(Date.parse(reserved.body.reservation.expiresAt)).to.equal(
        reserved.body.reservation.reservedUntil,
      );
      await reserve(as.bob, 'a').expect(409);
      await reserve(as.bob, 'zzz').expect(404);

      const list = await request(server).get('/xenon/api/reservation').set(as.bob).expect(200);
      expect(list.body.reservations).to.have.length(1);
      expect(list.body.reservations[0]).to.include({
        udid: 'a',
        host: 'mac-1',
        platform: 'android',
        reservedBy: aliceId,
      });
      // Expiry is set on the database clock, so allow for skew against this process.
      expect(list.body.reservations[0].remainingMs).to.be.closeTo(3_600_000, 60_000);

      await release(as.alice, 'a').expect(200);
      await release(as.alice, 'a').expect(400);
      await release(as.alice, 'zzz').expect(404);
    });
  });
});
