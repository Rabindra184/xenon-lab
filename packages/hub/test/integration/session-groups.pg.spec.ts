/**
 * Atomic multi-device allocation (XEN-130, ADR-0022) against a real Postgres: LeaseService's
 * group grant on its own, then the queue and session service with fake Nodes behind the gateway.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { DeviceState } from '@xenon-device-management/core';
import {
  LeaseNotHeldError,
  LeaseService,
  assignDevices,
  type GroupMember,
} from '../../src/lease/LeaseService';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import {
  GroupRequestError,
  LeasedSessionService,
  type SessionGroupOutcome,
} from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
const TTL = 60_000;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('assignDevices', () => {
  it('moves an earlier member off the only device a later one can use', () => {
    // Greedy in member order would give "any" the Pixel and leave "pixel" with nothing.
    expect(assignDevices([['pixel', 'other'], ['pixel']])).to.deep.equal(['other', 'pixel']);
  });

  it('leaves null where no assignment exists and keeps the best partial one', () => {
    expect(assignDevices([['a'], ['a'], ['b']])).to.deep.equal(['a', null, 'b']);
  });

  it('prefers each member its first choice when nothing competes', () => {
    expect(
      assignDevices([
        ['a', 'b'],
        ['c', 'd'],
      ]),
    ).to.deep.equal(['a', 'c']);
  });
});

(TEST_DATABASE_URL ? describe : describe.skip)('Session groups (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;

  before(() => {
    testDb = createTestDb('session_groups_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  describe('LeaseService.acquireGroup', () => {
    let leases: LeaseService;
    let nodeId: string;
    const owner = (id: string) => ({ type: 'session', id });
    const member = (id: string, extra: Partial<GroupMember> = {}): GroupMember => ({
      owner: owner(id),
      ...extra,
    });
    const group = (members: GroupMember[], extra: object = {}) =>
      leases.acquireGroup({
        organizationId: ORG,
        ttlMs: TTL,
        members,
        ...extra,
      });

    async function addDevice(udid: string, fields: Record<string, unknown> = {}): Promise<string> {
      const device = await db.device.create({
        data: {
          udid,
          host: 'node-a',
          platform: 'android',
          sdk: '14',
          lifecycleState: DeviceState.AVAILABLE,
          connectionState: 'CONNECTED',
          nodeId,
          ...fields,
        },
      });
      return device.id;
    }
    const stateOf = async (id: string): Promise<string> =>
      (await db.device.findUnique({ where: { id } })).lifecycleState;
    const active = () => db.deviceLease.findMany({ where: { state: 'ACTIVE' } });

    before(() => {
      leases = new LeaseService(db);
    });

    beforeEach(async () => {
      await db.devicePool.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
      // A Node that cleans, so ended leases leave their devices in CLEANUP (ADR-0013).
      nodeId = (
        await db.node.create({ data: { name: 'node-a', supportedCommands: ['device.cleanup'] } })
      ).id;
    });

    it('grants nothing when one member cannot be served, and says what was free', async () => {
      const pixel = await addDevice('pixel');
      // The organisation has an iPhone, just not a free one.
      await addDevice('iphone', { platform: 'ios', lifecycleState: DeviceState.LEASED });
      const result = await group([
        member('a', { platform: 'android' }),
        member('i', { platform: 'ios' }),
      ]);
      expect(result.granted).to.equal(null);
      expect(result).to.deep.include({ feasible: true, partial: [pixel, null] });
      expect(await active()).to.have.length(0);
      expect(await stateOf(pixel)).to.equal(DeviceState.AVAILABLE);
    });

    it('offers nothing to hold for a group no device of the organisation could serve', async () => {
      await addDevice('pixel');
      await addDevice('pooled', { platform: 'ios' });
      const pool = await db.devicePool.create({ data: { organizationId: ORG, name: 'p' } });
      await db.devicePoolDevice.create({
        data: { organizationId: ORG, udid: 'pooled', poolId: pool.id },
      });
      // No iPhone 18 exists; the only iPhone is in a pool bob is not on.
      for (const ios of [{ platform: 'ios', versionPrefix: '18' }, { platform: 'ios' }]) {
        const result = await group([
          member('a', { platform: 'android', creator: { type: 'user', id: 'bob' } }),
          member('i', { ...ios, creator: { type: 'user', id: 'bob' } }),
        ]);
        expect(result).to.deep.include({ granted: null, feasible: false, partial: [null, null] });
      }
    });

    it('grants every member its own device under one group id', async () => {
      const pixel = await addDevice('pixel');
      const iphone = await addDevice('iphone', { platform: 'ios', sdk: '18.1' });
      const result = await group([
        member('i', { platform: 'iOS', versionPrefix: '18' }),
        member('a', { platform: 'android' }),
      ]);
      expect(result.granted!.map((g) => g.device.udid)).to.deep.equal(['iphone', 'pixel']);
      expect(result.granted!.map((g) => g.lease.ownerId)).to.deep.equal(['i', 'a']);
      const groupIds = new Set(result.granted!.map((g) => g.lease.groupId));
      expect(groupIds.size).to.equal(1);
      expect([...groupIds][0]).to.be.a('string');
      expect(await stateOf(pixel)).to.equal(DeviceState.LEASED);
      expect(await stateOf(iphone)).to.equal(DeviceState.LEASED);
    });

    it('assigns a broad member around a narrow one that needs the only matching device', async () => {
      // The Pixel is the least recently used, so a member-by-member grant would hand it to "any".
      await addDevice('pixel', { model: 'Pixel 9' });
      await addDevice('galaxy', { model: 'Galaxy S24', lastLeasedAt: new Date() });
      const result = await group([
        member('any', { platform: 'android' }),
        member('pixel', { model: 'pixel 9' }),
      ]);
      expect(result.granted!.map((g) => g.device.udid)).to.deep.equal(['galaxy', 'pixel']);
    });

    it('never grants part of a group under contention, and never deadlocks', async () => {
      for (let i = 0; i < 6; i++) await addDevice(`d${i}`);
      for (let round = 0; round < 3; round++) {
        // Separate services, as separate Hub processes would be; members name devices in
        // different orders so that lock order differs between groups.
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, g) =>
            new LeaseService(db).acquireGroup({
              organizationId: ORG,
              ttlMs: TTL,
              members: [0, 1, 2].map((m) => member(`r${round}g${g}m${m}`, { platform: 'android' })),
            }),
          ),
        );
        const granted = results.filter((r) => r.granted);
        expect(granted, `round ${round}`).to.have.length(2);
        const byGroup = new Map<string, number>();
        for (const lease of await active()) {
          byGroup.set(lease.groupId, (byGroup.get(lease.groupId) ?? 0) + 1);
        }
        expect([...byGroup.values()]).to.deep.equal([3, 3]);
        const devices = granted.flatMap((r) => r.granted!.map((g) => g.device.id));
        expect(new Set(devices).size).to.equal(6);
        for (const r of granted) {
          await leases.release(r.granted![0].lease.id, r.granted![0].lease.fencingToken, 'done', {
            cleanup: false,
          });
        }
      }
    });

    it('gives exactly one of several overlapping groups both devices', async () => {
      await addDevice('pixel');
      await addDevice('iphone', { platform: 'ios' });
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, g) =>
          new LeaseService(db).acquireGroup({
            organizationId: ORG,
            ttlMs: TTL,
            members:
              g % 2
                ? [member(`o${g}a`, { platform: 'android' }), member(`o${g}i`, { platform: 'ios' })]
                : [
                    member(`o${g}i`, { platform: 'ios' }),
                    member(`o${g}a`, { platform: 'android' }),
                  ],
          }),
        ),
      );
      expect(results.filter((r) => r.granted)).to.have.length(1);
      expect(await active()).to.have.length(2);
    });

    it('ends the whole group when one member expires, every device through cleanup', async () => {
      const pixel = await addDevice('pixel');
      const iphone = await addDevice('iphone', { platform: 'ios' });
      const { granted } = await group([
        member('a', { platform: 'android' }),
        member('i', { platform: 'ios' }),
      ]);
      const [a, i] = granted!;
      await db.$executeRawUnsafe(
        `UPDATE device_leases SET expires_at = now() - interval '1 second' WHERE id = $1`,
        a.lease.id,
      );
      // Before the sweep, the other member is already not live.
      expect(await leases.isCurrent(iphone, i.lease.fencingToken)).to.equal(false);
      expect(await leases.findActiveByOwner(ORG, owner('i'))).to.equal(null);
      let err: unknown;
      await leases.renew(i.lease.id, i.lease.fencingToken, TTL).catch((e) => (err = e));
      expect(err).to.be.instanceOf(LeaseNotHeldError);

      expect(await leases.expireDue()).to.equal(2);
      const rows = await db.deviceLease.findMany({ orderBy: { ownerId: 'asc' } });
      expect(rows.map((r: any) => [r.ownerId, r.state, r.releaseReason])).to.deep.equal([
        ['a', 'EXPIRED', 'expired'],
        ['i', 'EXPIRED', 'group_member_ended'],
      ]);
      for (const id of [pixel, iphone]) {
        const device = await db.device.findUnique({ where: { id } });
        expect(device.lifecycleState).to.equal(DeviceState.CLEANUP);
        expect(device.cleanupId).to.be.a('string');
      }
    });

    it('renews every member at once and releases every member at once', async () => {
      const pixel = await addDevice('pixel');
      const iphone = await addDevice('iphone', { platform: 'ios' });
      const { granted } = await group([
        member('a', { platform: 'android' }),
        member('i', { platform: 'ios' }),
      ]);
      const [a, i] = granted!;
      const renewed = await leases.renew(i.lease.id, i.lease.fencingToken, 10 * TTL);
      const other = await db.deviceLease.findUnique({ where: { id: a.lease.id } });
      expect(other.expiresAt.getTime()).to.equal(renewed.expiresAt.getTime());
      expect(renewed.expiresAt.getTime()).to.be.greaterThan(i.lease.expiresAt.getTime());

      expect(await leases.release(a.lease.id, a.lease.fencingToken, 'done')).to.equal(true);
      expect(await active()).to.have.length(0);
      expect(await stateOf(pixel)).to.equal(DeviceState.CLEANUP);
      expect(await stateOf(iphone)).to.equal(DeviceState.CLEANUP);
      // The other member's release is now a no-op, not an error.
      expect(await leases.release(i.lease.id, i.lease.fencingToken, 'done')).to.equal(false);
    });

    it('applies pool rules to every member', async () => {
      await addDevice('shared');
      await addDevice('pooled');
      const pool = await db.devicePool.create({
        data: { organizationId: ORG, name: 'payments' },
      });
      await db.devicePoolDevice.create({
        data: { organizationId: ORG, udid: 'pooled', poolId: pool.id },
      });
      await db.devicePoolMember.create({
        data: { poolId: pool.id, actorType: 'user', actorId: 'alice' },
      });
      const two = (who: string) =>
        group([
          member(`${who}1`, { platform: 'android', creator: { type: 'user', id: who } }),
          member(`${who}2`, { platform: 'android', creator: { type: 'user', id: who } }),
        ]);
      expect((await two('bob')).granted).to.equal(null);
      expect(await active()).to.have.length(0);
      const alice = await two('alice');
      expect(alice.granted!.map((g) => g.device.udid).sort()).to.deep.equal(['pooled', 'shared']);
    });

    it('applies reservations to every member, and prefers the owner’s reserved device', async () => {
      await addDevice('free');
      const reservedId = await addDevice('reserved', { lastLeasedAt: new Date() });
      expect(
        await leases.reserve({
          organizationId: ORG,
          udid: 'reserved',
          reservedBy: 'alice',
          ttlMs: TTL,
        }),
      ).to.not.equal(null);
      const two = (who: string) =>
        group([
          member(`${who}1`, { platform: 'android', reservedBy: who }),
          member(`${who}2`, { platform: 'android', reservedBy: who }),
        ]);
      expect((await two('bob')).granted).to.equal(null);
      const alice = await two('alice');
      expect(alice.granted!.map((g) => g.device.udid)).to.deep.equal(['reserved', 'free']);
      await leases.release(alice.granted![0].lease.id, alice.granted![0].lease.fencingToken, 'x', {
        cleanup: false,
      });
      // The reservation outlives the group: the device goes back to its owner.
      expect(await stateOf(reservedId)).to.equal(DeviceState.RESERVED);
    });

    it('never grants a device it was told to leave alone', async () => {
      const held = await addDevice('held');
      await addDevice('other');
      expect(
        (await group([member('x'), member('y')], { excludeDeviceIds: [held] })).granted,
      ).to.equal(null);
      const single = await leases.acquire({
        organizationId: ORG,
        owner: owner('s'),
        ttlMs: TTL,
        excludeDeviceIds: [held],
      });
      expect(single!.device.udid).to.equal('other');
    });
  });

  describe('queue and sessions', () => {
    let server: http.Server;
    let gateway: NodeGateway;
    let android: FakeNode;
    let ios: FakeNode;
    let sessions: LeasedSessionService;
    let cleanup: DeviceCleanupService;
    const services: LeasedSessionService[] = [];
    const ANDROID = { platformName: 'Android' };
    const IOS = { platformName: 'iOS' };
    const PAIR = [
      { role: 'caller', capabilities: ANDROID },
      { role: 'callee', capabilities: IOS },
    ];

    function newService(): LeasedSessionService {
      const service = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        gateway,
        commandTimeoutMs: 1_000,
        // Rounds finish only in cleaned(): a device freed in the middle of the end's own dispatch
        // pass would go to whichever request that pass had reached, not the first in line.
        cleanup: { kick: () => undefined },
      });
      // As the Hub does: a cleaned device is free again, so serve whoever waits for one.
      cleanup.on('cleaned', () => {
        dispatching.add(service.dispatch().catch(() => undefined));
      });
      services.push(service);
      return service;
    }

    const dispatching = new Set<Promise<unknown>>();

    /** Finish the cleanup rounds ended leases opened (ADR-0013), then serve the queue. */
    async function cleaned(): Promise<void> {
      await cleanup.sweep();
      await cleanup.idle();
      // The dispatches the 'cleaned' listener started, so none is still claiming a request.
      await Promise.all([...dispatching]);
      dispatching.clear();
      await sessions.dispatch();
    }

    async function report(node: FakeNode, udids: string[], platform: 'android' | 'ios') {
      const stored = once(gateway, 'inventory');
      node.inventory(udids.map((udid) => ({ udid, platform })));
      await stored;
    }
    const statusOf = async (id: string) => (await sessions.get(id, ORG))!.status;
    const groupStatus = async (id: string) => (await sessions.getGroup(id, ORG))!.status;

    beforeEach(async () => {
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
      server = http.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 300 });
      gateway.attach(server);
      cleanup = new DeviceCleanupService({ db, gateway });
      android = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await android.connect({ name: 'linux-1', enrollmentToken: 'enroll' });
      ios = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await ios.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
      sessions = newService();
    });

    afterEach(async () => {
      for (const service of services.splice(0)) service.stop();
      cleanup.stop();
      await cleanup.idle();
      cleanup.removeAllListeners();
      await android.crash();
      await ios.crash();
      await gateway.close();
      await new Promise((resolve) => server.close(resolve));
    });

    it('allocates every member at once, each an ordinary session', async () => {
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
      const outcome = await sessions.createGroup(ME, PAIR);
      expect(outcome.status).to.equal('ALLOCATED');
      expect(outcome.members.map((m) => m.role)).to.deep.equal(['caller', 'callee']);
      const [caller, callee] = outcome.members as any[];
      expect([caller.device.udid, callee.device.udid]).to.deep.equal(['pixel', 'iphone']);
      expect(android.executed.map((c) => c.command_type)).to.include('lease.grant');
      expect(ios.executed.map((c) => c.command_type)).to.include('lease.grant');
      expect(await statusOf(caller.sessionId)).to.equal('ALLOCATED');

      // Ending one member's session ends the whole group.
      expect(await sessions.end(callee.sessionId, ORG)).to.equal(true);
      expect(await groupStatus(outcome.groupId)).to.equal('ENDED');
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);
    });

    it('waits as one request and holds what is free against requests behind it', async () => {
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
      const blocker = await sessions.create(ME, IOS);
      expect(blocker.status).to.equal('ALLOCATED');

      const waiting = await sessions.createGroup(ME, PAIR);
      expect(waiting).to.include({ status: 'QUEUED', position: 0 });
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);

      // The Pixel is free, but the group ahead needs it: a later single request waits behind it.
      const later = await sessions.create(ME, ANDROID);
      expect(later).to.include({ status: 'QUEUED', position: 1 });
      // A request ahead of the group is not held back (higher priority).
      const urgent = await sessions.create(ME, ANDROID, { priority: 5 });
      expect(urgent.status).to.equal('ALLOCATED');
      await sessions.end(urgent.sessionId, ORG);
      await cleaned();
      expect(await statusOf(later.sessionId)).to.equal('QUEUED');

      await sessions.end(blocker.sessionId, ORG);
      await cleaned();
      const served = (await sessions.getGroup(waiting.groupId, ORG)) as SessionGroupOutcome;
      expect(served.status).to.equal('ALLOCATED');
      expect(await statusOf(later.sessionId)).to.equal('QUEUED');
      await sessions.endGroup(waiting.groupId, ORG);
      await cleaned();
      expect(await statusOf(later.sessionId)).to.equal('ALLOCATED');
    });

    it('stops holding once the group gives up', async () => {
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
      expect((await sessions.create(ME, IOS)).status).to.equal('ALLOCATED');
      // Long enough for the request behind it to be queued while the group still waits, even on
      // a loaded machine (300 ms was not); then the group's deadline runs out.
      const waiting = await sessions.createGroup(ME, PAIR, { queueTimeoutMs: 3_000 });
      expect(waiting.status).to.equal('QUEUED');
      const later = await sessions.create(ME, ANDROID);
      expect(later.status).to.equal('QUEUED');
      await sleep(3_100);
      await sessions.dispatch();
      expect(await groupStatus(waiting.groupId)).to.equal('TIMED_OUT');
      expect(await statusOf(later.sessionId)).to.equal('ALLOCATED');
    });

    it('never holds for a group that no device could serve', async () => {
      await report(android, ['pixel'], 'android');
      // No iPhone at all: the group waits, but the Pixel goes to the request behind it.
      const waiting = await sessions.createGroup(ME, PAIR);
      expect(waiting.status).to.equal('QUEUED');
      expect((await sessions.create(ME, ANDROID)).status).to.equal('ALLOCATED');
    });

    it('holds across Hub processes: the database, not memory, keeps the hold', async () => {
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
      expect((await sessions.create(ME, IOS)).status).to.equal('ALLOCATED');
      const waiting = await sessions.createGroup(ME, PAIR);
      expect(waiting.status).to.equal('QUEUED');
      // A second process serves the later request; it has never seen the group.
      const later = await newService().create(ME, ANDROID);
      expect(later.status).to.equal('QUEUED');
    });

    it('serves pools and reservations per member from the stored request', async () => {
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
      const pool = await db.devicePool.create({ data: { organizationId: ORG, name: 'calls' } });
      await db.devicePoolDevice.create({
        data: { organizationId: ORG, udid: 'pixel', poolId: pool.id },
      });
      await db.devicePoolMember.create({
        data: { poolId: pool.id, actorType: 'user', actorId: 'tester' },
      });
      const leases = new LeaseService(db);
      expect(
        await leases.reserve({
          organizationId: ORG,
          udid: 'iphone',
          reservedBy: 'tester',
          ttlMs: TTL,
        }),
      ).to.not.equal(null);
      const bob = { orgId: ORG, actor: { type: 'user' as const, id: 'bob' } };
      const bobs = await sessions.createGroup(bob, PAIR);
      expect(bobs.status).to.equal('QUEUED');
      const mine = await sessions.createGroup(ME, PAIR);
      expect(mine.status).to.equal('ALLOCATED');
      expect(mine.members.map((m: any) => m.device.udid)).to.deep.equal(['pixel', 'iphone']);
      expect(await groupStatus(bobs.groupId)).to.equal('QUEUED');
      await db.devicePool.deleteMany();
    });

    it('gives every lease back when one Node refuses its grant', async () => {
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
      ios.behaviour = 'reject';
      const outcome = await sessions.createGroup(ME, PAIR);
      expect(outcome.status).to.equal('QUEUED');
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);
      const rows = await db.sessionRequest.findMany({ where: { groupId: outcome.groupId } });
      expect(rows.map((r: any) => r.attempts)).to.deep.equal([1, 1]);
      // The Node that took its grant was told to drop it.
      expect(android.executed.map((c) => c.command_type)).to.include('lease.end');
      // The group still has its claim: a request behind it does not get the Pixel meanwhile.
      const later = await sessions.create(ME, ANDROID);
      expect(later.status).to.equal('QUEUED');

      ios.behaviour = 'ok';
      await sessions.dispatch();
      expect(await groupStatus(outcome.groupId)).to.equal('ALLOCATED');
    });

    it('expires every member when one lease runs out', async () => {
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
      const outcome = await sessions.createGroup(ME, PAIR);
      const caller = outcome.members[0] as any;
      await db.$executeRawUnsafe(
        `UPDATE device_leases SET expires_at = now() - interval '1 second' WHERE owner_id = $1`,
        caller.sessionId,
      );
      const after = (await sessions.getGroup(outcome.groupId, ORG))!;
      expect(after.status).to.equal('EXPIRED');
      expect(after.members.map((m) => m.status)).to.deep.equal(['EXPIRED', 'EXPIRED']);
      expect(await sessions.renew(outcome.members[1].sessionId, ORG)).to.equal(null);
    });

    it('cancels a waiting group from any member and counts it once in line', async () => {
      const first = await sessions.createGroup(ME, PAIR);
      const single = await sessions.create(ME, ANDROID);
      expect(single).to.include({ status: 'QUEUED', position: 1 });
      expect(await sessions.end(first.members[1].sessionId, ORG)).to.equal(true);
      expect(await groupStatus(first.groupId)).to.equal('CANCELLED');
      expect(await sessions.get(single.sessionId, ORG)).to.include({ position: 0 });
    });

    it('refuses a malformed group before queueing anything', async () => {
      const refusal = (members: any) =>
        sessions.createGroup(ME, members).then(
          () => null,
          (e) => e,
        );
      expect(await refusal([])).to.be.instanceOf(GroupRequestError);
      expect(
        await refusal(Array.from({ length: 11 }, (_, i) => ({ role: `r${i}` }))),
      ).to.be.instanceOf(GroupRequestError);
      expect(await refusal([{ role: 'a' }, { role: 'a' }])).to.be.instanceOf(GroupRequestError);
      expect(await refusal([{ role: 'has space' }])).to.be.instanceOf(GroupRequestError);
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    it('serves overlapping groups from two Hub processes one after the other', async () => {
      await report(android, ['p1', 'p2', 'p3'], 'android');
      const other = newService();
      const two = [
        { role: 'a', capabilities: ANDROID },
        { role: 'b', capabilities: ANDROID },
      ];
      const [g1, g2] = await Promise.all([
        sessions.createGroup(ME, two),
        other.createGroup(ME, two),
      ]);
      const statuses = [g1.status, g2.status].sort();
      expect(statuses).to.deep.equal(['ALLOCATED', 'QUEUED']);
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(2);
      const [won, lost] = g1.status === 'ALLOCATED' ? [g1, g2] : [g2, g1];
      await sessions.endGroup(won.groupId, ORG);
      // The won group's devices are wiped before the other group gets them (ADR-0013).
      await cleaned();
      expect(await groupStatus(lost.groupId)).to.equal('ALLOCATED');
    });
  });
});
