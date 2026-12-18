/**
 * The persisted session queue against a real Postgres, with a fake Node behind the gateway.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import type {
  AllocatedSession,
  LeasedSessionOptions,
  QueuedSession,
} from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

const ANDROID = { platformName: 'Android' };
const IOS = { platformName: 'iOS' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Session queue (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let node: FakeNode;
  let sessions: LeasedSessionService;
  let cleanup: DeviceCleanupService;
  const services: LeasedSessionService[] = [];

  /** A separate service instance on the same database, as a second Hub process would be. */
  function newService(options: Partial<LeasedSessionOptions> = {}): LeasedSessionService {
    const service = new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      gateway,
      commandTimeoutMs: 1_000,
      // Rounds finish only in cleaned(): a device freed in the middle of the end's own dispatch
      // pass would go to whichever request that pass had reached, not the first in line.
      cleanup: { kick: () => undefined },
      ...options,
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

  async function report(udids: string[], platform: 'android' | 'ios' = 'android'): Promise<void> {
    const stored = once(gateway, 'inventory');
    node.inventory(udids.map((udid) => ({ udid, platform })));
    await stored;
  }

  const statusOf = async (id: string) => (await sessions.get(id, ORG))!.status;

  before(() => {
    testDb = createTestDb('queue_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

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
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
    sessions = newService();
  });

  afterEach(async () => {
    for (const service of services.splice(0)) service.stop();
    cleanup.stop();
    await cleanup.idle();
    cleanup.removeAllListeners();
    await node.crash();
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves waiting requests in arrival order as the device comes free', async () => {
    await report(['a']);
    const first = (await sessions.create(ME, ANDROID)) as AllocatedSession;
    const second = (await sessions.create(ME, ANDROID)) as QueuedSession;
    const third = (await sessions.create(ME, ANDROID)) as QueuedSession;
    expect([first.status, second.status, third.status]).to.deep.equal([
      'ALLOCATED',
      'QUEUED',
      'QUEUED',
    ]);
    expect([second.position, third.position]).to.deep.equal([0, 1]);

    await sessions.end(first.sessionId, ORG);
    await cleaned();
    const served = (await sessions.get(second.sessionId, ORG)) as AllocatedSession;
    expect(served.status).to.equal('ALLOCATED');
    expect(BigInt(served.fencingToken) > BigInt(first.fencingToken)).to.equal(true);
    expect(await sessions.get(third.sessionId, ORG)).to.include({ status: 'QUEUED', position: 0 });

    await sessions.end(second.sessionId, ORG);
    await cleaned();
    expect(await statusOf(third.sessionId)).to.equal('ALLOCATED');
  });

  it('serves a higher priority request before earlier ones', async () => {
    await report(['a']);
    const holder = await sessions.create(ME, ANDROID);
    const normal = await sessions.create(ME, ANDROID);
    const urgent = (await sessions.create(ME, ANDROID, { priority: 10 })) as QueuedSession;
    expect(urgent.position).to.equal(0);
    await sessions.end(holder.sessionId, ORG);
    await cleaned();
    expect(await statusOf(urgent.sessionId)).to.equal('ALLOCATED');
    expect(await statusOf(normal.sessionId)).to.equal('QUEUED');
  });

  it('a request nothing can serve does not block the ones behind it', async () => {
    const ios = await sessions.create(ME, IOS);
    expect(ios.status).to.equal('QUEUED');
    await report(['pixel']);
    const android = await sessions.create(ME, ANDROID);
    expect(android.status).to.equal('ALLOCATED');
    expect(await statusOf(ios.sessionId)).to.equal('QUEUED');
  });

  it('a queued request survives a Hub restart', async () => {
    const waiting = await sessions.create(ME, ANDROID);
    expect(waiting.status).to.equal('QUEUED');

    // Nothing of the first service is reused: only the database carries the request over.
    const afterRestart = newService();
    await report(['a']);
    await afterRestart.dispatch();
    const served = (await afterRestart.get(waiting.sessionId, ORG)) as AllocatedSession;
    expect(served.status).to.equal('ALLOCATED');
    expect(served.device.udid).to.equal('a');
    expect(node.executed[0].params).to.include({ owner_id: waiting.sessionId });
  });

  it('times out a request that waited past its deadline', async () => {
    const waiting = await sessions.create(ME, ANDROID, { queueTimeoutMs: 150 });
    await sleep(350);
    await report(['a']);
    await sessions.dispatch();
    expect(await sessions.get(waiting.sessionId, ORG)).to.include({ status: 'TIMED_OUT' });
    expect(await db.deviceLease.count()).to.equal(0);
  });

  it('a cancelled request is never served', async () => {
    const waiting = await sessions.create(ME, ANDROID);
    expect(await sessions.end(waiting.sessionId, ORG)).to.equal(true);
    await report(['a']);
    await sessions.dispatch();
    expect(await statusOf(waiting.sessionId)).to.equal('CANCELLED');
    expect(await sessions.end(waiting.sessionId, ORG)).to.equal(false);
    expect((await sessions.create(ME, ANDROID)).status).to.equal('ALLOCATED');
  });

  it('waitMs holds the call open until the device is free', async () => {
    await report(['a']);
    const holder = await sessions.create(ME, ANDROID);
    const started = Date.now();
    setTimeout(() => void sessions.end(holder.sessionId, ORG).then(() => cleaned()), 200);
    const waited = await sessions.create(ME, ANDROID, { waitMs: 5_000 });
    expect(waited.status).to.equal('ALLOCATED');
    expect(Date.now() - started).to.be.within(150, 2_000);
  });

  it('waitMs returns QUEUED when nothing came free in time', async () => {
    const started = Date.now();
    const outcome = await sessions.create(ME, ANDROID, { waitMs: 300 });
    expect(outcome.status).to.equal('QUEUED');
    expect(Date.now() - started).to.be.within(250, 1_500);
  });

  it('retries a grant the Node refused, and fails after the attempt limit', async () => {
    await report(['a']);
    node.behaviour = 'reject';
    const retried = await sessions.create(ME, ANDROID);
    expect(retried.status).to.equal('QUEUED');
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);
    node.behaviour = 'ok';
    await sessions.dispatch();
    expect(await statusOf(retried.sessionId)).to.equal('ALLOCATED');
    await sessions.end(retried.sessionId, ORG);
    await cleaned();

    node.behaviour = 'reject';
    const doomed = await sessions.create(ME, ANDROID);
    await sessions.dispatch();
    await sessions.dispatch();
    expect(await sessions.get(doomed.sessionId, ORG)).to.include({
      status: 'FAILED',
      reason: 'rejected',
    });
    expect(
      (await db.sessionRequest.findUnique({ where: { id: doomed.sessionId } })).attempts,
    ).to.equal(3);
  });

  it('two Hub processes draining one queue never serve a request or device twice', async () => {
    await report(['d1', 'd2', 'd3', 'd4', 'd5']);
    const queue = new SessionQueue(db);
    const ids = Array.from({ length: 20 }, (_, i) => `req-${String(i).padStart(2, '0')}`);
    for (const id of ids) {
      await queue.enqueue({
        organizationId: ORG,
        id,
        capabilities: ANDROID,
        leaseTtlMs: 60_000,
        queueTimeoutMs: 60_000,
      });
    }
    const other = newService();
    await Promise.all([sessions.dispatch(), other.dispatch(), sessions.dispatch()]);

    const states = await db.sessionRequest.groupBy({ by: ['state'], _count: true });
    expect(Object.fromEntries(states.map((s: any) => [s.state, s._count]))).to.deep.equal({
      ALLOCATED: 5,
      QUEUED: 15,
    });
    const active = await db.deviceLease.findMany({ where: { state: 'ACTIVE' } });
    expect(new Set(active.map((l: any) => l.deviceId)).size).to.equal(5);
    expect(new Set(active.map((l: any) => l.ownerId)).size).to.equal(5);
    expect(node.executed).to.have.length(5);
  });

  it('stores who asked and in which organisation, and hides the request from others', async () => {
    const queue = new SessionQueue(db);
    const stored = await queue.enqueue({
      organizationId: ORG,
      createdBy: { type: 'service_account', id: 'ci' },
      id: 'mine',
      capabilities: ANDROID,
      leaseTtlMs: 60_000,
      queueTimeoutMs: 60_000,
    });
    expect(stored.organizationId).to.equal(ORG);
    const row = await db.sessionRequest.findUnique({ where: { id: 'mine' } });
    expect(row).to.include({ createdByType: 'service_account', createdById: 'ci' });
    expect(await queue.get('mine', 'org_other')).to.equal(null);
    expect((await queue.get('mine', ORG))!.id).to.equal('mine');
    expect((await queue.get('mine'))!.id).to.equal('mine');
  });

  it('recovers a request a crashed Hub had claimed, and the device it had leased', async () => {
    await report(['a']);
    const queue = new SessionQueue(db);
    await queue.enqueue({
      organizationId: ORG,
      id: 'orphan',
      capabilities: ANDROID,
      leaseTtlMs: 60_000,
      queueTimeoutMs: 60_000,
    });
    // Simulate a Hub that claimed the request, leased the device, then died before recording it.
    await queue.claimNext([]);
    const lost = await new LeaseService(db).acquire({
      organizationId: ORG,
      owner: { type: 'session', id: 'orphan' },
      ttlMs: 60_000,
    });
    await sessions.dispatch();
    expect(await statusOf('orphan')).to.equal('QUEUED');

    const recovering = newService({ abandonedClaimMs: 100 });
    await sleep(250);
    await recovering.dispatch();
    const served = (await recovering.get('orphan', ORG)) as AllocatedSession;
    expect(served.status).to.equal('ALLOCATED');
    expect(BigInt(served.fencingToken) > lost!.lease.fencingToken).to.equal(true);
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);
  });

  it('reports EXPIRED when the lease ran out, and gives the device to the next request', async () => {
    await report(['a']);
    const shortLived = await sessions.create(ME, ANDROID, { ttlMs: 150 });
    const waiting = await sessions.create(ME, ANDROID);
    await sleep(350);
    await sessions.dispatch();
    expect(await sessions.get(shortLived.sessionId, ORG)).to.include({ status: 'EXPIRED' });
    // The expired lease's device is wiped before the next request gets it.
    expect(await statusOf(waiting.sessionId)).to.equal('QUEUED');
    await cleaned();
    expect(await statusOf(waiting.sessionId)).to.equal('ALLOCATED');
  });

  it('once started, serves the queue by itself when a Node reports a device', async () => {
    sessions.start(gateway, 60_000);
    const waiting = await sessions.create(ME, ANDROID);
    await report(['a']);
    for (let i = 0; i < 40 && (await statusOf(waiting.sessionId)) !== 'ALLOCATED'; i++) {
      await sleep(50);
    }
    expect(await statusOf(waiting.sessionId)).to.equal('ALLOCATED');
  });

  // A request the queue has claimed is still waiting as far as its client can tell.
  describe('cancelled while the queue is serving it', () => {
    /** A Node that runs cleanup, so a lease released with one leaves its device in CLEANUP. */
    beforeEach(async () => {
      await node.crash();
      await node.reconnect('mac-1', ['lease.grant', 'lease.end', 'device.cleanup']);
    });

    /** A Hub that runs `cancel` once the Node has accepted a grant, before it records it. */
    function cancellingAtGrant(
      cancel: (sessionId: string) => Promise<unknown>,
      nth = 1,
    ): LeasedSessionService {
      let grants = 0;
      return newService({
        history: new SessionHistory(db),
        gateway: {
          sendCommand: async (nodeId, command) => {
            const result = await gateway.sendCommand(nodeId, command);
            if (command.commandType === 'lease.grant' && ++grants === nth) {
              await cancel(command.params!.owner_id as string);
            }
            return result;
          },
        },
      });
    }

    /** A Hub that runs `cancel` after claiming a request, before it asks for a device. */
    function cancellingAtClaim(
      cancel: (sessionId: string) => Promise<unknown>,
    ): LeasedSessionService {
      const queue = new SessionQueue(db);
      const heldAhead = queue.heldAhead.bind(queue);
      queue.heldAhead = async (id) => {
        await cancel(id);
        return heldAhead(id);
      };
      return newService({ queue, history: new SessionHistory(db) });
    }

    /** No lease held, no history row, and every device free without a cleanup. */
    async function expectNothingLeft(sessionIds: string[]): Promise<void> {
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);
      expect(await db.session.count({ where: { id: { in: sessionIds } } })).to.equal(0);
      const devices = await db.device.findMany();
      expect(devices.map((d: any) => d.lifecycleState)).to.deep.equal(
        devices.map(() => 'AVAILABLE'),
      );
    }

    const commands = () => node.executed.map((c) => c.command_type);

    it('is cancelled before it has a device, and the device it then gets is given back', async () => {
      await report(['a']);
      let answered: boolean | undefined;
      let id = '';
      const hub = cancellingAtClaim(async (sessionId) => {
        id = sessionId;
        answered = await sessions.end(sessionId, ORG);
      });
      const outcome = await hub.create(ME, ANDROID, { waitMs: 5_000 });

      expect(answered).to.equal(true);
      expect(outcome.status).to.equal('CANCELLED');
      await expectNothingLeft([id]);
      // Cancelled before its Node was told, so the Node is never told at all.
      expect(commands()).to.deep.equal([]);
      expect((await sessions.create(ME, ANDROID)).status).to.equal('ALLOCATED');
    });

    it('is cancelled while its Node is being told, and the Node is told it ended', async () => {
      await report(['a']);
      let answered: boolean | undefined;
      const hub = cancellingAtGrant(async (sessionId) => {
        answered = await sessions.end(sessionId, ORG);
      });
      const outcome = await hub.create(ME, ANDROID);

      expect(answered).to.equal(true);
      expect(outcome.status).to.equal('CANCELLED');
      await expectNothingLeft([outcome.sessionId]);
      expect(commands()).to.deep.equal(['lease.grant', 'lease.end']);
    });

    it('gives back every device of a group cancelled while its Nodes are being told', async () => {
      await report(['a', 'b']);
      let answered: boolean | undefined;
      const hub = cancellingAtGrant(async (sessionId) => {
        answered = await sessions.end(sessionId, ORG);
      }, 2);
      const group = await hub.createGroup(ME, [
        { role: 'caller', capabilities: ANDROID },
        { role: 'callee', capabilities: ANDROID },
      ]);

      expect(answered).to.equal(true);
      expect(group.status).to.equal('CANCELLED');
      await expectNothingLeft(group.members.map((m) => m.sessionId));
      expect(commands()).to.deep.equal(['lease.grant', 'lease.grant', 'lease.end', 'lease.end']);
    });

    /** A Hub that ends the request just after recording its grant, before its history. */
    function endingOnceAllocated(end: (sessionId: string) => Promise<unknown>) {
      const queue = new SessionQueue(db);
      const markAll = queue.markAllAllocated.bind(queue);
      queue.markAllAllocated = async (members) => {
        const moved = await markAll(members);
        await end(members[0].id);
        return moved;
      };
      return newService({ queue, history: new SessionHistory(db) });
    }

    const historyOf = async (ids: string[]) =>
      (await db.session.findMany({ where: { id: { in: ids } } })).map((r: any) => [
        r.status,
        r.failureReason,
      ]);

    it('records the result of an end that arrives before the history is written', async () => {
      await report(['a']);
      const ending = newService({ history: new SessionHistory(db) });
      const hub = endingOnceAllocated((id) => ending.end(id, ORG, 'gave up', 'failed'));
      const outcome = await hub.create(ME, ANDROID);

      expect(outcome.status).to.equal('ENDED');
      expect(await historyOf([outcome.sessionId])).to.deep.equal([['failed', 'gave up']]);
    });

    it('does the same for every member of a group', async () => {
      await report(['a', 'b']);
      const ending = newService({ history: new SessionHistory(db) });
      const hub = endingOnceAllocated((id) => ending.end(id, ORG));
      const group = await hub.createGroup(ME, [
        { role: 'caller', capabilities: ANDROID },
        { role: 'callee', capabilities: ANDROID },
      ]);

      expect(group.status).to.equal('ENDED');
      expect(await historyOf(group.members.map((m) => m.sessionId))).to.deep.equal([
        ['success', null],
        ['success', null],
      ]);
    });

    it('frees at once the device a Hub leased for it and then died holding', async () => {
      await report(['a']);
      const queue = new SessionQueue(db);
      await queue.enqueue({
        organizationId: ORG,
        id: 'orphan-cancelled',
        capabilities: ANDROID,
        leaseTtlMs: 60_000,
        queueTimeoutMs: 60_000,
      });
      // Claimed and leased by a Hub that never records it or comes back.
      await queue.claimNext([]);
      await new LeaseService(db).acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 'orphan-cancelled' },
        ttlMs: 60_000,
      });

      expect(await sessions.end('orphan-cancelled', ORG)).to.equal(true);
      expect(await statusOf('orphan-cancelled')).to.equal('CANCELLED');
      await expectNothingLeft(['orphan-cancelled']);
    });

    it('gives back the device of a grant whose claim another Hub returned to the queue', async () => {
      await report(['a']);
      const hub = cancellingAtGrant((sessionId) =>
        db.sessionRequest.updateMany({
          where: { id: sessionId, state: 'DISPATCHING' },
          data: { state: 'QUEUED', claimedAt: null },
        }),
      );
      const outcome = await hub.create(ME, ANDROID);

      expect(outcome.status).to.equal('QUEUED');
      await expectNothingLeft([outcome.sessionId]);
    });
  });
});
