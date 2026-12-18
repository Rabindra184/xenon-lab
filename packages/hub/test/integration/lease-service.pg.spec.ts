/**
 * LeaseService against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set:
 *
 *   docker run -d --rm --name xenon-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
 *   XENON_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/postgres \
 *     pnpm --filter @xenon-device-management/hub exec mocha --no-config -r ts-node/register --exit test/integration/lease-service.pg.spec.ts
 *
 * Each run migrates a throwaway schema and drops it afterwards.
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import { LeaseNotHeldError, LeaseService } from '../../src/lease/LeaseService';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import { cleanDevices } from '../support/cleanDevices';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('LeaseService (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  const owner = (id: string) => ({ type: 'session', id });
  let db: any;
  let leases: LeaseService;

  async function addDevice(udid: string, fields: Record<string, unknown> = {}): Promise<string> {
    const device = await db.device.create({
      data: {
        udid,
        host: 'node-a',
        nodeId: 'node-a',
        platform: 'android',
        sdk: '14',
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
        ...fields,
      },
    });
    return device.id;
  }

  const stateOf = async (id: string): Promise<string> =>
    (await db.device.findUnique({ where: { id } })).lifecycleState;

  before(() => {
    testDb = createTestDb('lease_test');
    db = testDb.db;
    leases = new LeaseService(db);
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
  });

  it('grants a lease, marks the device LEASED and refuses a second owner', async () => {
    const id = await addDevice('d1');
    const first = await leases.acquire({ organizationId: ORG, owner: owner('s1'), ttlMs: 60_000 });
    expect(first!.device.udid).to.equal('d1');
    expect(first!.lease.state).to.equal('ACTIVE');
    expect(typeof first!.lease.fencingToken).to.equal('bigint');
    expect(await stateOf(id)).to.equal(DeviceState.LEASED);
    expect(
      await leases.acquire({ organizationId: ORG, owner: owner('s2'), ttlMs: 60_000 }),
    ).to.equal(null);
    expect(await leases.isCurrent(id, first!.lease.fencingToken)).to.equal(true);
  });

  it('gives each device to exactly one of 50 concurrent requests', async () => {
    for (let i = 0; i < 10; i++) await addDevice(`d${i}`);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        leases.acquire({ organizationId: ORG, owner: owner(`s${i}`), ttlMs: 60_000 }),
      ),
    );
    const granted = results.filter((r) => r !== null);
    expect(granted).to.have.length(10);
    expect(new Set(granted.map((r) => r!.device.id)).size).to.equal(10);
    expect(new Set(granted.map((r) => r!.lease.fencingToken)).size).to.equal(10);
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(10);
  });

  it('prefers the least recently leased device', async () => {
    await addDevice('a');
    await addDevice('b');
    const first = await leases.acquire({ organizationId: ORG, owner: owner('s1'), ttlMs: 60_000 });
    await leases.release(first!.lease.id, first!.lease.fencingToken);
    const second = await leases.acquire({ organizationId: ORG, owner: owner('s2'), ttlMs: 60_000 });
    expect(first!.device.udid).to.equal('a');
    expect(second!.device.udid).to.equal('b');
  });

  it('filters by platform, version prefix, udid and tags', async () => {
    await addDevice('ios-1', { platform: 'ios', sdk: '17.4', tags: '["smoke","tablet"]' });
    await addDevice('and-1', { platform: 'android', sdk: '14', tags: 'not json' });
    const request = (extra: object) =>
      leases.acquire({ organizationId: ORG, owner: owner('s'), ttlMs: 60_000, ...extra });

    expect(await request({ platform: 'iOS', versionPrefix: '18' })).to.equal(null);
    expect(await request({ tags: ['smoke', 'phone'] })).to.equal(null);
    expect(await request({ udid: 'missing' })).to.equal(null);
    const ios = await request({ platform: 'iOS', versionPrefix: '17', tags: ['smoke'] });
    expect(ios!.device.udid).to.equal('ios-1');
    const android = await request({ udid: 'and-1' });
    expect(android!.device.udid).to.equal('and-1');
  });

  it('never leases a device that is not AVAILABLE and CONNECTED', async () => {
    await addDevice('q', { lifecycleState: DeviceState.QUARANTINED });
    await addDevice('m', { lifecycleState: DeviceState.MAINTENANCE });
    await addDevice('x', { connectionState: 'DISCONNECTED' });
    await addDevice('n', { connectionState: 'NOT_READY' });
    expect(
      await leases.acquire({ organizationId: ORG, owner: owner('s'), ttlMs: 60_000 }),
    ).to.equal(null);
  });

  it('reserve waits for a briefly locked device instead of calling it busy', async () => {
    const id = await addDevice('locked');
    // Another transaction (e.g. a Node reconcile) holds the device row for a moment.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.$transaction(async (tx: any) => {
      await tx.$queryRawUnsafe(`SELECT id FROM "Device" WHERE id = $1 FOR UPDATE`, id);
      locked();
      await held;
    });
    await isLocked;
    const reserving = leases.reserve({
      udid: 'locked',
      reservedBy: 'alice',
      ttlMs: 60_000,
      organizationId: ORG,
    });
    await sleep(200);
    release();
    await holder;
    const reserved = await reserving;
    expect(reserved, 'a momentarily locked device must not be reported as busy').to.not.equal(null);
    expect(await stateOf(id)).to.equal(DeviceState.RESERVED);
  });

  it('release frees the device, is safe to repeat and rejects a wrong token', async () => {
    const id = await addDevice('d1');
    const { lease } = (await leases.acquire({
      organizationId: ORG,
      owner: owner('s1'),
      ttlMs: 60_000,
    }))!;
    let error: unknown;
    await leases.release(lease.id, lease.fencingToken + 1n).catch((e) => (error = e));
    expect(error).to.be.instanceOf(LeaseNotHeldError);
    expect(await stateOf(id)).to.equal(DeviceState.LEASED);

    expect(await leases.release(lease.id, lease.fencingToken)).to.equal(true);
    expect(await leases.release(lease.id, lease.fencingToken)).to.equal(false);
    // Never back in the pool before it is wiped (ADR-0013).
    expect(await stateOf(id)).to.equal(DeviceState.CLEANUP);
    await cleanDevices(db);
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);
    expect(await leases.isCurrent(id, lease.fencingToken)).to.equal(false);
  });

  it('renew extends a held lease', async () => {
    await addDevice('d1');
    const { lease } = (await leases.acquire({
      organizationId: ORG,
      owner: owner('s1'),
      ttlMs: 2_000,
    }))!;
    const renewed = await leases.renew(lease.id, lease.fencingToken, 60_000);
    expect(renewed.expiresAt.getTime()).to.be.greaterThan(lease.expiresAt.getTime() + 30_000);
  });

  it('an expired owner cannot renew, release or pass the fencing check', async () => {
    const id = await addDevice('d1');
    const stale = (await leases.acquire({ organizationId: ORG, owner: owner('old'), ttlMs: 150 }))!
      .lease;
    await sleep(400);

    // No sweep has run: acquiring expires the overdue lease itself, and the device it frees
    // waits for its cleanup before anyone gets it.
    expect(
      await leases.acquire({ organizationId: ORG, owner: owner('new'), ttlMs: 60_000 }),
    ).to.equal(null);
    expect(await stateOf(id)).to.equal(DeviceState.CLEANUP);
    await cleanDevices(db);
    const fresh = (await leases.acquire({
      organizationId: ORG,
      owner: owner('new'),
      ttlMs: 60_000,
    }))!.lease;
    expect(fresh.fencingToken > stale.fencingToken).to.equal(true);
    expect(await leases.isCurrent(id, stale.fencingToken)).to.equal(false);
    expect(await leases.isCurrent(id, fresh.fencingToken)).to.equal(true);

    let renewError: unknown;
    await leases.renew(stale.id, stale.fencingToken, 60_000).catch((e) => (renewError = e));
    expect(renewError).to.be.instanceOf(LeaseNotHeldError);

    // The stale owner's release is a no-op and must not free the new owner's device.
    expect(await leases.release(stale.id, stale.fencingToken)).to.equal(false);
    expect(await stateOf(id)).to.equal(DeviceState.LEASED);
    expect((await leases.getActiveLease(id))!.id).to.equal(fresh.id);
  });

  it('expireDue ends overdue leases and frees their devices', async () => {
    const a = await addDevice('a');
    const b = await addDevice('b');
    await leases.acquire({ organizationId: ORG, owner: owner('short'), ttlMs: 150, udid: 'a' });
    await leases.acquire({ organizationId: ORG, owner: owner('long'), ttlMs: 60_000, udid: 'b' });
    await sleep(400);
    expect(await leases.expireDue()).to.equal(1);
    expect(await leases.expireDue()).to.equal(0);
    expect(await stateOf(a)).to.equal(DeviceState.CLEANUP);
    await cleanDevices(db);
    expect(await stateOf(a)).to.equal(DeviceState.AVAILABLE);
    expect(await stateOf(b)).to.equal(DeviceState.LEASED);
    const expired = await db.deviceLease.findFirst({ where: { deviceId: a } });
    expect(expired.state).to.equal('EXPIRED');
  });

  it('cleans a device unplugged during its lease once it is back, never granting it meanwhile', async () => {
    const id = await addDevice('d1');
    const { lease } = (await leases.acquire({
      organizationId: ORG,
      owner: owner('s1'),
      ttlMs: 60_000,
    }))!;
    await db.device.update({ where: { id }, data: { connectionState: 'DISCONNECTED' } });
    await leases.release(lease.id, lease.fencingToken);
    // Only connected devices are cleaned: it waits in CLEANUP, its round open.
    await cleanDevices(db);
    expect(await stateOf(id)).to.equal(DeviceState.CLEANUP);
    expect(
      await leases.acquire({ organizationId: ORG, owner: owner('s2'), ttlMs: 60_000 }),
    ).to.equal(null);
    expect(
      await leases.reserve({ organizationId: ORG, udid: 'd1', reservedBy: 'alice', ttlMs: 60_000 }),
    ).to.equal(null);
  });

  it("leases only the requesting organisation's devices and stamps the lease with it", async () => {
    await db.organization.upsert({
      where: { id: 'org_other' },
      create: { id: 'org_other', name: 'Other', slug: 'other' },
      update: {},
    });
    const theirs = await addDevice('theirs', { organizationId: 'org_other' });
    expect(
      await leases.acquire({ organizationId: ORG, owner: owner('s1'), ttlMs: 60_000 }),
    ).to.equal(null);
    expect(await stateOf(theirs)).to.equal(DeviceState.AVAILABLE);
    const granted = await leases.acquire({
      organizationId: 'org_other',
      owner: owner('s2'),
      ttlMs: 60_000,
    });
    expect(granted!.device.udid).to.equal('theirs');
    const row = await db.deviceLease.findUnique({ where: { id: granted!.lease.id } });
    expect(row.organizationId).to.equal('org_other');
    expect(await leases.findActiveByOwner(ORG, owner('s2'))).to.equal(null);
    expect((await leases.findActiveByOwner('org_other', owner('s2')))!.lease.id).to.equal(
      granted!.lease.id,
    );
    expect(await leases.listActive(ORG, 'OWNERSHIP')).to.deep.equal([]);
  });

  it('the database itself refuses a second active lease for one device', async () => {
    const id = await addDevice('d1');
    await leases.acquire({ organizationId: ORG, owner: owner('s1'), ttlMs: 60_000 });
    let error: any;
    await db.deviceLease
      .create({
        data: {
          deviceId: id,
          ownerType: 'session',
          ownerId: 'rogue',
          organizationId: 'org_default',
          expiresAt: new Date(Date.now() + 60_000),
        },
      })
      .catch((e: unknown) => (error = e));
    expect(error?.code).to.equal('P2002');
  });
});
