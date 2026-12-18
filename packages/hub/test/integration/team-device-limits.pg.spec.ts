/**
 * Team device limits (SCH-012, docs/adr/0046) against a real Postgres: which team a grant is
 * charged to, the limit checked inside the grant's own transaction (also across concurrent
 * grants), one device counted once whether reserved, held by an SDK lease or used by a session
 * on either, and what the queue, groups, SDK leases and reservations do over the limit. Skipped
 * unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import type { Principal } from '../../src/auth/principal';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { PoolAccessError, TeamRequiredError } from '../../src/device/selection';
import { LeaseService, TeamQuotaError } from '../../src/lease/LeaseService';
import { SdkLeaseError, SdkLeaseService } from '../../src/lease/SdkLeaseService';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { GroupRequestError, LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TeamService } from '../../src/teams/TeamService';
import { cleanDevices } from '../support/cleanDevices';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const CAPS = ['automation.start', 'device.cleanup', 'stream.open'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function principal(id: string, extra: Partial<Principal> = {}): Principal {
  return {
    orgId: ORG,
    actor: { type: 'user', id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
    ...extra,
  };
}

async function refusal<T extends Error>(
  p: Promise<unknown>,
  type: new (...a: any[]) => T,
): Promise<T> {
  try {
    await p;
  } catch (err) {
    if (err instanceof type) return err;
    throw err;
  }
  throw new Error(`expected ${type.name}`);
}

(TEST_DATABASE_URL ? describe : describe.skip)('Team device limits (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let leases: LeaseService;
  let teams: TeamService;
  let sets: DeviceSetService;
  let queue: SessionQueue;
  let sessions: LeasedSessionService;
  /** On payments only. */
  let alice: Principal;
  /** On payments and search. */
  let carol: Principal;
  /** On no team. */
  let bob: Principal;
  let payments: string;
  let search: string;
  const creator = (p: Principal) => p.actor;

  before(async () => {
    testDb = createTestDb('team_limits_test');
    db = testDb.db;
    const ids: Record<string, string> = {};
    for (const name of ['alice', 'carol', 'bob']) {
      const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
      await db.membership.create({
        data: { userId: user.id, organizationId: ORG, role: 'engineer' },
      });
      ids[name] = user.id;
    }
    alice = principal(ids.alice);
    carol = principal(ids.carol);
    bob = principal(ids.bob);
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  async function device(udid: string) {
    return db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        name: udid,
        platform: 'android',
        sdk: '15',
        reportedCapabilities: JSON.stringify(CAPS),
        organizationId: ORG,
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
  }

  const limit = (team: string, maxDevices: number | null) =>
    db.team.update({ where: { id: team }, data: { maxDevices } });

  beforeEach(async () => {
    await db.sdkLease.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.devicePool.deleteMany();
    await db.team.deleteMany();
    for (const udid of ['shared', 'pay-1', 'pay-2', 'pay-3', 'both-1', 'named-1']) {
      await device(udid);
    }
    leases = new LeaseService(db);
    teams = new TeamService(db);
    sets = new DeviceSetService(db);
    queue = new SessionQueue(db);
    sessions = new LeasedSessionService({
      leases,
      queue,
      selection: sets,
      maxGrantAttempts: 1,
      gateway: { sendCommand: async () => ({}) },
    });
    payments = (
      await teams.create(ORG, {
        name: 'payments',
        members: [
          { type: 'user', id: alice.actor.id },
          { type: 'user', id: carol.actor.id },
        ],
      })
    ).id;
    search = (
      await teams.create(ORG, { name: 'search', members: [{ type: 'user', id: carol.actor.id }] })
    ).id;
    await sets.create(ORG, 'pool', {
      name: 'pay-pool',
      devices: ['pay-1', 'pay-2', 'pay-3'],
      members: [{ type: 'team', id: payments }],
    });
    // Both of carol's teams admit her here.
    await sets.create(ORG, 'pool', {
      name: 'both-pool',
      devices: ['both-1'],
      members: [
        { type: 'team', id: payments },
        { type: 'team', id: search },
      ],
    });
    // alice is listed by name as well as through payments.
    await sets.create(ORG, 'pool', {
      name: 'named-pool',
      devices: ['named-1'],
      members: [
        { type: 'team', id: payments },
        { type: 'user', id: alice.actor.id },
      ],
    });
  });

  const take = (p: Principal, extra: Record<string, unknown> = {}, ttlMs = 60_000) =>
    leases.acquire({
      organizationId: ORG,
      owner: { type: 'session', id: `s-${Math.random()}` },
      ttlMs,
      creator: creator(p),
      ...extra,
    });

  describe('which team is charged', () => {
    it('charges the one team whose pool membership admitted the creator', async () => {
      const got = await take(alice, { udid: 'pay-1' });
      expect(got!.lease.teamId).to.equal(payments);
    });

    it('charges nobody for a device in no pool, or of a pool that lists the creator by name', async () => {
      expect((await take(alice, { udid: 'shared' }))!.lease.teamId).to.equal(null);
      expect((await take(alice, { udid: 'named-1' }))!.lease.teamId).to.equal(null);
    });

    it('charges the named team for any device, pooled or not', async () => {
      expect((await take(carol, { udid: 'shared', team: search }))!.lease.teamId).to.equal(search);
      expect((await take(carol, { udid: 'both-1', team: search }))!.lease.teamId).to.equal(search);
    });

    it('charges no team when several admit the creator and none has a limit', async () => {
      expect((await take(carol, { udid: 'both-1' }))!.lease.teamId).to.equal(null);
    });

    it('refuses, as team_required, when several admit the creator and one has a limit', async () => {
      await limit(search, 5);
      await refusal(take(carol, { udid: 'both-1' }), TeamRequiredError);
      expect(await db.deviceLease.count()).to.equal(0);
      // Naming one settles it.
      expect((await take(carol, { udid: 'both-1', team: payments }))!.lease.teamId).to.equal(
        payments,
      );
      // The same is known before a session is queued when the request names the device or pool.
      await refusal(sessions.create(carol, { 'appium:udid': 'both-1' }), TeamRequiredError);
      await refusal(sessions.create(carol, { 'xenon:pool': 'both-pool' }), TeamRequiredError);
      expect(await db.sessionRequest.count()).to.equal(0);
      expect(await leases.teamRequired(ORG, creator(alice), { pool: 'both-pool' })).to.equal(false);
    });
  });

  describe('the limit', () => {
    it('blocks a grant over it and frees capacity on release', async () => {
      await limit(payments, 1);
      const first = await take(alice, { pool: 'pay-pool' });
      expect(first!.lease.teamId).to.equal(payments);
      const over = await refusal(take(alice, { pool: 'pay-pool' }), TeamQuotaError);
      expect(over.limit).to.equal(1);
      expect(over.inUse).to.equal(1);
      // A device it is not charged for is still granted.
      expect((await take(alice, { udid: 'shared' }))!.lease.teamId).to.equal(null);
      await leases.release(first!.lease.id, first!.lease.fencingToken);
      expect((await take(alice, { pool: 'pay-pool' }))!.lease.teamId).to.equal(payments);
    });

    it('frees capacity when a lease runs out', async () => {
      await limit(payments, 1);
      await take(alice, { pool: 'pay-pool' }, 50);
      await sleep(120);
      // No sweep ran: the grant ends the overdue lease itself, then counts.
      expect((await take(alice, { pool: 'pay-pool' }))!.lease.teamId).to.equal(payments);
    });

    it('is never exceeded by concurrent grants on separate connections', async () => {
      await limit(payments, 2);
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => take(alice, { pool: 'pay-pool' })),
      );
      const granted = results.filter((r) => r.status === 'fulfilled' && r.value !== null);
      const refused = results.filter(
        (r) => r.status === 'rejected' && r.reason instanceof TeamQuotaError,
      );
      // Anything else an attempt ended in is named, so a failure here explains itself.
      const unexpected = results.flatMap((r) =>
        r.status === 'rejected' && !(r.reason instanceof TeamQuotaError) ? [String(r.reason)] : [],
      );
      expect(unexpected, unexpected.join('\n')).to.deep.equal([]);
      expect(granted).to.have.length(2);
      expect(granted.length + refused.length).to.equal(8);
      const [{ n }] = await db.$queryRawUnsafe(
        `SELECT count(*)::int AS n FROM device_leases WHERE team_id = $1 AND state = 'ACTIVE'`,
        payments,
      );
      expect(n).to.equal(2);
    });

    it('counts a reservation, and a session on it as the same device', async () => {
      await limit(payments, 1);
      const reserved = await leases.reserve({
        organizationId: ORG,
        udid: 'pay-1',
        reservedBy: alice.actor.id,
        reservedByType: 'user',
        ttlMs: 60_000,
      });
      expect(reserved!.lease.teamId).to.equal(payments);
      await refusal(take(alice, { udid: 'pay-2' }), TeamQuotaError);
      // The session on her own reservation adds nothing.
      const own = await take(alice, { reservedBy: alice.actor.id });
      expect(own!.device.udid).to.equal('pay-1');
      expect(own!.lease.teamId).to.equal(payments);
      expect((await teams.get(principal('x', { role: 'org_admin' }), payments))!.inUse).to.equal(1);
      // A second reservation over the limit is refused.
      await refusal(
        leases.reserve({
          organizationId: ORG,
          udid: 'pay-2',
          reservedBy: alice.actor.id,
          reservedByType: 'user',
          ttlMs: 60_000,
        }),
        TeamQuotaError,
      );
    });

    it('counts an SDK lease and a session on it once', async () => {
      await limit(payments, 1);
      const sdk = await leases.acquireGroup({
        organizationId: ORG,
        ttlMs: 60_000,
        sdkLease: 'lease-1',
        members: [{ owner: { type: 'sdk_lease', id: '' }, pool: 'pay-pool', creator: alice.actor }],
      });
      expect(sdk.granted![0].lease.teamId).to.equal(payments);
      const deviceId = sdk.granted![0].device.id;
      const onLease = await take(alice, {
        deviceIds: [deviceId],
        reservedBy: 'lease-1',
        reservedByType: 'sdk_lease',
      });
      expect(onLease!.device.id).to.equal(deviceId);
      expect(onLease!.lease.teamId).to.equal(payments);
      await refusal(take(alice, { pool: 'pay-pool' }), TeamQuotaError);
    });

    it('lets a group take all its devices only within the limit, and hold nothing otherwise', async () => {
      const member = {
        owner: { type: 'session', id: 'g' },
        pool: 'pay-pool',
        creator: alice.actor,
      };
      await limit(payments, 1);
      const never = await leases.acquireGroup({
        organizationId: ORG,
        ttlMs: 60_000,
        members: [member, member],
      });
      expect(never).to.deep.include({ granted: null, feasible: false, quota: true });
      expect((never as any).partial).to.deep.equal([null, null]);
      await limit(payments, 2);
      await take(alice, { udid: 'pay-3' });
      const later = await leases.acquireGroup({
        organizationId: ORG,
        ttlMs: 60_000,
        members: [member, member],
      });
      expect(later).to.deep.include({ granted: null, feasible: true, quota: true });
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);
      await limit(payments, 3);
      const granted = await leases.acquireGroup({
        organizationId: ORG,
        ttlMs: 60_000,
        members: [member, member],
      });
      expect(granted.granted!.map((g) => g.lease.teamId)).to.deep.equal([payments, payments]);
    });
  });

  describe('the queue', () => {
    it('passes a request over its limit by, keeps its place and serves it once a device is back', async () => {
      await limit(payments, 1);
      const first: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(first.status).to.equal('ALLOCATED');
      const waiting: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(waiting.status).to.equal('QUEUED');
      // Someone behind it, not over any limit, is served meanwhile.
      const behind: any = await sessions.create(bob, { 'appium:udid': 'shared' });
      expect(behind.status).to.equal('ALLOCATED');
      // It says what it waits for, and stops saying so once served (ADR-0056).
      expect(await sessions.get(waiting.sessionId, ORG)).to.include({
        status: 'QUEUED',
        waitingFor: 'team_limit',
      });
      expect(await db.sessionRequest.count({ where: { heldDeviceId: { not: null } } })).to.equal(0);
      await sessions.end(first.sessionId, ORG);
      await sessions.dispatch();
      const served: any = await sessions.get(waiting.sessionId, ORG);
      expect(served.status).to.equal('ALLOCATED');
      expect(served).to.not.have.property('waitingFor');
    });

    it('refuses a group larger than its team limit, and holds nothing for one over it', async () => {
      await limit(payments, 1);
      const pay = { 'xenon:pool': 'pay-pool', 'xenon:team': 'payments' };
      await refusal(
        sessions.createGroup(alice, [
          { role: 'a', capabilities: pay },
          { role: 'b', capabilities: pay },
        ]),
        GroupRequestError,
      );
      await limit(payments, 2);
      const held: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(held.status).to.equal('ALLOCATED');
      const group: any = await sessions.createGroup(alice, [
        { role: 'a', capabilities: { 'xenon:pool': 'pay-pool' } },
        { role: 'b', capabilities: { 'xenon:pool': 'pay-pool' } },
      ]);
      expect(group.status).to.equal('QUEUED');
      // Two devices are free, but its team has room for one: it holds neither.
      expect(await db.sessionRequest.count({ where: { heldDeviceId: { not: null } } })).to.equal(0);
      await sessions.end(held.sessionId, ORG);
      await sessions.dispatch();
      expect((await sessions.getGroup(group.groupId, ORG))!.status).to.equal('ALLOCATED');
    });
  });

  describe('SDK leases and reservations', () => {
    it('refuses an SDK lease over the limit with 409 quota_exceeded when it will not wait', async () => {
      await limit(payments, 1);
      await take(alice, { pool: 'pay-pool' });
      const sdk = new SdkLeaseService({ db, leases, queue });
      const err = await refusal(
        sdk.create(alice, { filters: { platform: 'android', udid: 'pay-2' } }),
        SdkLeaseError,
      );
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('quota_exceeded');
      expect(err.extra.retryAfterMs).to.equal(2_000);
      // With a wait it queues instead, holding nothing.
      const waiting = await sdk.create(alice, {
        filters: { platform: 'android', udid: 'pay-2' },
        waitMs: 60_000,
      });
      expect(waiting.status).to.equal('waiting');
    });

    it("queues a waiting SDK lease in its team's fair line (ADR-0056)", async () => {
      await limit(payments, 1);
      await take(alice, { pool: 'pay-pool' });
      const sdk = new SdkLeaseService({ db, leases, queue });
      await sdk.create(alice, {
        team: payments,
        filters: { platform: 'android', udid: 'pay-2' },
        waitMs: 60_000,
      });
      const [row] = await db.sessionRequest.findMany({ where: { kind: 'sdk_lease' } });
      expect(row.capabilities).to.deep.equal({ 'xenon:team': payments });
    });

    it('refuses a reservation over the limit with quota_exceeded', async () => {
      await limit(payments, 1);
      await take(alice, { pool: 'pay-pool' });
      const manager = new ReservationManager(leases, db);
      await refusal(
        manager.reserve(ORG, 'pay-2', alice.actor.id, '1h', undefined, 'user', null),
        TeamQuotaError,
      );
    });
  });

  describe('review follow-ups', () => {
    const offline = (udids: string[]) =>
      db.device.updateMany({
        where: { udid: { in: udids } },
        data: { lifecycleState: DeviceState.MAINTENANCE },
      });
    const heldTeams = async () =>
      (
        await db.sessionRequest.findMany({
          where: { heldTeamId: { not: null } },
          select: { heldTeamId: true },
        })
      ).map((r: any) => r.heldTeamId);

    it('makes a broad request wait, not fail, when the only free device is in an ambiguous pool', async () => {
      await limit(search, 5);
      await offline(['pay-1', 'pay-2', 'pay-3', 'named-1']);
      const first: any = await sessions.create(carol, {});
      expect(first.status).to.equal('ALLOCATED');
      expect(first.device.udid).to.equal('shared');
      // both-1 is free, but which of carol's teams it would charge is ambiguous: never granted.
      const second: any = await sessions.create(carol, {});
      expect(second.status).to.equal('QUEUED');
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);
      await sessions.end(first.sessionId, ORG);
      // The device is wiped before it is served again (ADR-0013).
      await cleanDevices(db);
      await sessions.dispatch();
      const served: any = await sessions.get(second.sessionId, ORG);
      expect(served.status).to.equal('ALLOCATED');
      expect(served.device.udid).to.equal('shared');
    });

    it('holds nothing for a waiting group that can never fit its team limit', async () => {
      await limit(payments, 1);
      await offline(['pay-2', 'pay-3']);
      const group: any = await sessions.createGroup(alice, [
        { role: 'a', capabilities: { 'xenon:pool': 'pay-pool' } },
        { role: 'b', capabilities: { 'xenon:pool': 'pay-pool' } },
      ]);
      expect(group.status).to.equal('QUEUED');
      expect(await db.sessionRequest.count({ where: { heldDeviceId: { not: null } } })).to.equal(0);
      expect(await heldTeams()).to.deep.equal([]);
      // A request behind it, within the limit, gets the free device.
      const single: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(single.status).to.equal('ALLOCATED');
      expect(single.device.udid).to.equal('pay-1');
    });

    it('keeps a waiting group its team capacity against later requests of the team', async () => {
      await limit(payments, 2);
      const s1: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(s1.status).to.equal('ALLOCATED');
      const group: any = await sessions.createGroup(alice, [
        { role: 'a', capabilities: { 'xenon:pool': 'pay-pool' } },
        { role: 'b', capabilities: { 'xenon:pool': 'pay-pool' } },
      ]);
      expect(group.status).to.equal('QUEUED');
      expect(await heldTeams()).to.deep.equal([payments, payments]);
      // Behind the group, a single of the same team finds the room the group waits for taken.
      const s2: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(s2.status).to.equal('QUEUED');
      // Another team's request is not held back.
      expect(((await sessions.create(bob, { 'appium:udid': 'shared' })) as any).status).to.equal(
        'ALLOCATED',
      );
      await sessions.end(s1.sessionId, ORG);
      await sessions.dispatch();
      expect((await sessions.getGroup(group.groupId, ORG))!.status).to.equal('ALLOCATED');
      expect(await heldTeams()).to.deep.equal([]);
      const s3: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(s3.status).to.equal('QUEUED');
      expect((await sessions.get(s2.sessionId, ORG))!.status).to.equal('QUEUED');
    });

    it('keeps a waiting group its team capacity against a reservation of the team', async () => {
      await limit(payments, 2);
      const s1: any = await sessions.create(alice, { 'xenon:pool': 'pay-pool' });
      expect(s1.status).to.equal('ALLOCATED');
      const group: any = await sessions.createGroup(alice, [
        { role: 'a', capabilities: { 'xenon:pool': 'pay-pool' } },
        { role: 'b', capabilities: { 'xenon:pool': 'pay-pool' } },
      ]);
      expect(group.status).to.equal('QUEUED');
      expect(await heldTeams()).to.deep.equal([payments, payments]);
      const manager = new ReservationManager(leases, db);
      // One payments device is in use and the group waits for the other: none left to reserve.
      await refusal(
        manager.reserve(ORG, 'pay-2', alice.actor.id, '1h', undefined, 'user', null),
        TeamQuotaError,
      );
      // A reservation charged to no team is not held back.
      await manager.reserve(ORG, 'shared', alice.actor.id, '1h', undefined, 'user', null);
      await sessions.end(s1.sessionId, ORG);
      await sessions.dispatch();
      expect((await sessions.getGroup(group.groupId, ORG))!.status).to.equal('ALLOCATED');
    });

    it('never charges one device to two members of a waiting group', async () => {
      // pay-1 is free and charged to payments; shared is busy and charges nobody. One member
      // takes pay-1 now and the other waits for shared: one payments device, within its limit.
      await limit(payments, 1);
      await offline(['pay-2', 'pay-3', 'both-1', 'named-1']);
      expect((await take(bob, { udid: 'shared' }))!.device.udid).to.equal('shared');
      const member = { owner: { type: 'session', id: 'g' }, creator: alice.actor };
      const group = await leases.acquireGroup({
        organizationId: ORG,
        ttlMs: 60_000,
        members: [member, member],
      });
      expect(group).to.deep.include({ granted: null, feasible: true });
      expect((group as any).quota).to.equal(undefined);

      const sdk = new SdkLeaseService({ db, leases, queue });
      const filters = { platform: 'android' };
      const waiting = await sdk.create(alice, {
        members: [{ filters }, { filters }],
        waitMs: 30_000,
      });
      expect(waiting.status).to.equal('waiting');
    });

    it('lets a reservation and an SDK lease name the team to charge', async () => {
      await limit(search, 5);
      const manager = new ReservationManager(leases, db);
      await refusal(
        manager.reserve(ORG, 'both-1', carol.actor.id, '1h', undefined, 'user', null),
        TeamRequiredError,
      );
      // bob is in neither team.
      await refusal(
        manager.reserve(ORG, 'both-1', bob.actor.id, '1h', undefined, 'user', null, 'payments'),
        PoolAccessError,
      );
      await manager.reserve(
        ORG,
        'both-1',
        carol.actor.id,
        '1h',
        undefined,
        'user',
        null,
        'payments',
      );
      const [reserved] = await db.deviceLease.findMany({ where: { state: 'ACTIVE' } });
      expect(reserved.teamId).to.equal(payments);
      // Her own reservation decides the team: naming the device needs no team (rule 1).
      const own: any = await sessions.create(carol, { 'appium:udid': 'both-1' });
      expect(own.status).to.equal('ALLOCATED');
      expect((await db.deviceLease.findFirst({ where: { kind: 'OWNERSHIP' } })).teamId).to.equal(
        payments,
      );
      await db.deviceLease.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.device.updateMany({ data: { lifecycleState: DeviceState.AVAILABLE } });

      const sdk = new SdkLeaseService({ db, leases, queue });
      const unnamed = await refusal(
        sdk.create(carol, { filters: { platform: 'android', udid: 'both-1' } }),
        SdkLeaseError,
      );
      expect([unnamed.status, unnamed.code]).to.deep.equal([400, 'team_required']);
      const forbidden = await refusal(
        sdk.create(bob, { filters: { platform: 'android', udid: 'shared' }, team: 'search' }),
        SdkLeaseError,
      );
      expect(forbidden.status).to.equal(403);
      const named = await sdk.create(carol, {
        filters: { platform: 'android', udid: 'both-1' },
        team: 'search',
      });
      expect(named.status).to.equal('granted');
      const [held] = await db.deviceLease.findMany({ where: { state: 'ACTIVE' } });
      expect(held.teamId).to.equal(search);
    });
  });
});
