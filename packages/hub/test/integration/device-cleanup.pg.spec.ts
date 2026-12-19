/**
 * Device cleanup after every lease (ADR-0013) against a real Postgres, with a fake Node that
 * runs device.cleanup. Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { targetOf } from '../support/deviceTarget';
import { once } from 'events';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import { DeviceState } from '@xenon-device-management/core';
import { DeviceAdminService } from '../../src/device/DeviceAdminService';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import type { DeviceCleanupOptions } from '../../src/device/DeviceCleanupService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeAdminService } from '../../src/node-gateway/NodeAdminService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import type { AllocatedSession, QueuedSession } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { ALL_COMMANDS, FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const ANDROID = { platformName: 'Android' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const AFTER_RESTORE = path.resolve(__dirname, '../../../../scripts/backup/after-restore.sql');

(TEST_DATABASE_URL ? describe : describe.skip)('Device cleanup (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let port: number;
  let gateway: NodeGateway;
  let node: FakeNode;
  let leases: LeaseService;
  let sessions: LeasedSessionService;
  let cleanup: DeviceCleanupService;

  /**
   * A cleanup service and a session service on it. Sessions do not kick cleanup unless `kick`
   * is set, so each test decides when a pass runs.
   */
  function newCleanup(
    options: Partial<DeviceCleanupOptions> = {},
    kick = false,
  ): DeviceCleanupService {
    cleanup = new DeviceCleanupService({
      db,
      gateway,
      timeoutMs: 2_000,
      retryDelayMs: 0,
      ...options,
    });
    cleanup.on('cleaned', () => void sessions.dispatch());
    sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      gateway,
      cleanup: kick ? cleanup : undefined,
      commandTimeoutMs: 1_000,
    });
    return cleanup;
  }

  /** Run cleanup passes until every claimed device has its answer recorded. */
  async function settle(): Promise<void> {
    await cleanup.sweep();
    await cleanup.idle();
  }

  async function report(udids: string[], ready = true): Promise<void> {
    const stored = once(gateway, 'inventory');
    node.inventory(udids.map((udid) => ({ udid, ready })));
    await stored;
  }

  const device = (udid: string) => db.device.findFirst({ where: { udid } });
  const stateOf = async (udid: string): Promise<string> => (await device(udid)).lifecycleState;

  /**
   * What xenon-restore.sh runs on a freshly restored database (ADR-0050), statement by statement:
   * the database these tests built stands in for the restored dump.
   */
  async function afterRestore(gap = 1_000_000_000): Promise<void> {
    const statements = fs
      .readFileSync(AFTER_RESTORE, 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .replace(/(?<!:):gap\b/g, String(gap))
      .split(/;\s*$/m)
      .map((statement) => statement.trim())
      .filter((statement) => statement && !/^(BEGIN|COMMIT)$/i.test(statement));
    await db.$transaction(async (tx: any) => {
      for (const statement of statements) await tx.$queryRawUnsafe(statement);
    });
  }

  async function endSession(): Promise<AllocatedSession> {
    const session = (await sessions.create(ME, ANDROID)) as AllocatedSession;
    expect(session.status).to.equal('ALLOCATED');
    await sessions.end(session.sessionId, ORG);
    return session;
  }

  /** null: an older Node that lists no supported commands. */
  async function connect(supportedCommands: string[] | null = ALL_COMMANDS): Promise<void> {
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({
      name: 'mac-1',
      enrollmentToken: 'enroll',
      supportedCommands: supportedCommands ?? undefined,
      noCleanup: supportedCommands === null,
    });
  }

  before(() => {
    testDb = createTestDb('cleanup_test');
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
    port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 300 });
    gateway.attach(server);
    leases = new LeaseService(db);
    await connect();
    newCleanup();
  });

  afterEach(async () => {
    cleanup.stop();
    sessions.stop();
    await cleanup.idle();
    await node.crash();
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('cleans the device on the Node when its session ends, then returns it to the pool', async () => {
    await report(['a']);
    const session = await endSession();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    expect((await device('a')).cleanupId).to.be.a('string');

    await settle();
    expect(node.cleanups).to.have.length(1);
    const [command] = node.cleanups;
    expect(command.device_udid).to.equal('a');
    expect(command.fencing_token).to.equal(session.fencingToken);
    expect(command.params).to.include({ lease_id: session.leaseId, reason: 'session_ended' });
    const after = await device('a');
    expect(after.lifecycleState).to.equal(DeviceState.AVAILABLE);
    expect(after.cleanupId).to.equal(null);
  });

  it('starts cleaning as soon as a session ends, without waiting for the next pass', async () => {
    newCleanup({}, true);
    await report(['a']);
    await endSession();
    for (let i = 0; i < 50 && (await stateOf('a')) !== DeviceState.AVAILABLE; i++) await sleep(20);
    expect(node.cleanups).to.have.length(1);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('grants nothing while the device is being cleaned, then serves the waiting request', async () => {
    node.cleanupDelayMs = 400;
    await report(['a']);
    await endSession();
    void cleanup.sweep();

    const waiting = (await sessions.create(ME, ANDROID)) as QueuedSession;
    expect(waiting.status).to.equal('QUEUED');
    expect(
      await leases.acquire({ organizationId: ORG, owner: { type: 'x', id: '1' }, ttlMs: 1e4 }),
    ).to.equal(null);
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);

    await cleanup.idle();
    await sessions.dispatch();
    expect((await sessions.get(waiting.sessionId, ORG))!.status).to.equal('ALLOCATED');
  });

  it('quarantines the device when the Node reports cleanup failed', async () => {
    node.cleanupBehaviour = 'error';
    await report(['a']);
    await endSession();
    await settle();
    const after = await device('a');
    expect(after.lifecycleState).to.equal(DeviceState.QUARANTINED);
    expect(after.stateReason).to.match(/^cleanup failed: cleanup_failed: simulated/);
    // Still not wiped: it must be cleaned again before anyone uses it.
    expect(after.cleanupId).to.be.a('string');
  });

  it('quarantines the device when cleanup does not finish in time', async () => {
    newCleanup({ timeoutMs: 300 });
    node.cleanupBehaviour = 'ack-only';
    await report(['a']);
    await endSession();
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    expect((await device('a')).stateReason).to.match(/did not finish/);
  });

  it('retries a refused cleanup and quarantines after three refusals in a row', async () => {
    node.cleanupBehaviour = 'reject';
    await report(['a']);
    await endSession();
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    expect((await device('a')).cleanupAttempts).to.equal(1);
    await settle();
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    expect((await device('a')).stateReason).to.match(/not confirmed after 3 attempts/);
  });

  it('re-sends a round under the same command id, so the Node answers from its stored result', async () => {
    node.cleanupBehaviour = 'reject';
    await report(['a']);
    await endSession();
    await settle();
    node.cleanupBehaviour = 'ok';
    await settle();
    const ids = node.commands.filter((c) => c.command_type === 'device.cleanup');
    expect(ids).to.have.length(2);
    expect(ids[0].command_id).to.equal(ids[1].command_id);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('cleans after a lease that expired because its client vanished', async () => {
    await report(['a']);
    await sessions.create(ME, ANDROID);
    await db.$executeRawUnsafe(`UPDATE device_leases SET expires_at = now() - interval '1 hour'`);
    expect(await leases.expireDue()).to.equal(1);
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await settle();
    expect(node.cleanups).to.have.length(1);
    expect(node.cleanups[0].params).to.include({ reason: 'expired' });
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('does not clean after a grant the Node refused: the client never had the device', async () => {
    node.behaviour = 'reject';
    await report(['a']);
    const outcome = await sessions.create(ME, ANDROID);
    expect(outcome.status).to.not.equal('ALLOCATED');
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    expect((await device('a')).cleanupId).to.equal(null);
  });

  it('quarantines a device in cleanup that no Node owns, keeping its round open', async () => {
    newCleanup();
    await report(['a']);
    await endSession();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await db.device.updateMany({ where: { udid: 'a' }, data: { nodeId: null } });
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    const row = await device('a');
    expect(row.cleanupId).to.not.equal(null);
    expect(row.stateReason).to.contain('no Node owns the device');
    expect(node.cleanups).to.have.length(0);
  });

  it('quarantines a device whose Node was revoked during its session, naming the revoke', async () => {
    await report(['a']);
    await sessions.create(ME, ANDROID);
    const nodeId = (await device('a')).nodeId;
    // As the Nodes page does: leases end, the connection drops, the devices are unreachable.
    await new NodeAdminService(db, leases, gateway).revoke(ORG, nodeId);
    for (let i = 0; i < 50 && (await device('a')).connectionState !== 'DISCONNECTED'; i++) {
      await sleep(20);
    }
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);

    await settle();
    const row = await device('a');
    expect(row.lifecycleState).to.equal(DeviceState.QUARANTINED);
    expect(row.stateReason).to.match(/^cleanup failed: its Node mac-1 was revoked/);
    expect(row.cleanupId).to.be.a('string');
    expect(node.cleanups).to.have.length(0);
  });

  it('a revoked Node restored and reconnected cleans its device once it is unquarantined', async () => {
    await report(['a']);
    await sessions.create(ME, ANDROID);
    const nodeId = (await device('a')).nodeId;
    const admin = new NodeAdminService(db, leases, gateway);
    await admin.revoke(ORG, nodeId);
    for (let i = 0; i < 50 && (await device('a')).connectionState !== 'DISCONNECTED'; i++) {
      await sleep(20);
    }
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);

    await admin.restore(ORG, nodeId);
    await connect();
    await report(['a']);
    expect((await device('a')).nodeId).to.equal(nodeId);
    // Still quarantined: the sweep must not clean or requarantine it behind the operator's back.
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    expect(node.cleanups).to.have.length(0);

    expect(
      await new DeviceAdminService(db).unquarantine(ORG, await targetOf(db, ORG, 'a')),
    ).to.equal(DeviceState.CLEANUP);
    await settle();
    expect(node.cleanups).to.have.length(1);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('a phone moved from a revoked Node to another is cleaned there before anyone gets it', async () => {
    await report(['a']);
    await sessions.create(ME, ANDROID);
    await new NodeAdminService(db, leases, gateway).revoke(ORG, (await device('a')).nodeId);
    for (let i = 0; i < 50 && (await device('a')).connectionState !== 'DISCONNECTED'; i++) {
      await sleep(20);
    }
    await settle();

    const other = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await other.connect({
      name: 'mac-2',
      enrollmentToken: 'enroll',
      supportedCommands: ALL_COMMANDS,
    });
    try {
      const stored = once(gateway, 'inventory');
      other.inventory([{ udid: 'a', ready: true }]);
      await stored;
      const moved = await db.device.findFirst({ where: { udid: 'a', host: 'mac-2' } });
      expect(moved.cleanupId).to.be.a('string');
      expect(
        await leases.acquire({ organizationId: ORG, owner: { type: 'x', id: '1' }, ttlMs: 1e4 }),
      ).to.equal(null);

      await settle();
      expect(other.cleanups).to.have.length(1);
      const after = await db.device.findFirst({ where: { udid: 'a', host: 'mac-2' } });
      expect(after.lifecycleState).to.equal(DeviceState.AVAILABLE);
    } finally {
      await other.crash();
    }
  });

  it('quarantines an unreachable device in cleanup that no Node owns', async () => {
    await report(['a']);
    await endSession();
    await report([]);
    await db.device.updateMany({ where: { udid: 'a' }, data: { nodeId: null } });
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    expect((await device('a')).stateReason).to.contain('no Node owns the device');
  });

  it('quarantines a device in cleanup whose Node no longer exists', async () => {
    await report(['a']);
    await endSession();
    await report([]);
    await db.device.updateMany({ where: { udid: 'a' }, data: { nodeId: 'node-gone' } });
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    expect((await device('a')).stateReason).to.contain('its Node no longer exists');
  });

  it('keeps waiting, not quarantined, for a device whose Node is only offline', async () => {
    await report(['a']);
    await endSession();
    await node.crash();
    for (let i = 0; i < 50 && (await device('a')).connectionState !== 'DISCONNECTED'; i++) {
      await sleep(20);
    }
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);

    await connect();
    await report(['a']);
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('quarantines, never returns unwiped, a device whose Node does not run cleanup', async () => {
    await node.crash();
    await connect(null);
    newCleanup();
    await report(['a']);
    await endSession();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await settle();
    expect(node.commands.map((c) => c.command_type)).to.not.include('device.cleanup');
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    const row = await device('a');
    // The round stays open: an unquarantine sends it through cleanup again, not to the pool.
    expect(row.cleanupId).to.not.equal(null);
    expect(row.stateReason).to.contain('upgrade the Node');
  });

  it('records what a Node runs and never sends it a command type it did not list', async () => {
    expect((await db.node.findFirst()).supportedCommands).to.include('device.cleanup');
    await node.crash();
    await connect(null);
    await report(['a']);
    expect((await db.node.findFirst()).supportedCommands).to.deep.equal([]);
    expect(gateway.supports(node.nodeId!, 'device.cleanup')).to.equal(false);
    expect(gateway.supports(node.nodeId!, 'lease.grant')).to.equal(true);
    const error = await gateway
      .sendCommand(node.nodeId!, {
        commandType: 'device.cleanup',
        deviceUdid: 'a',
        fencingToken: 1n,
      })
      .catch((e) => e);
    expect(error).to.include({ code: 'rejected', outcomeUnknown: false });
    expect(node.commands).to.have.length(0);
  });

  it('a Node reconnecting mid-cleanup does not get its device quarantined', async () => {
    newCleanup({ timeoutMs: 5_000 });
    node.cleanupBehaviour = 'ack-only';
    await report(['a']);
    await endSession();
    void cleanup.sweep();
    for (let i = 0; i < 50 && node.cleanups.length === 0; i++) await sleep(10);
    // The same Node again on a new socket, before the Hub saw the old one close.
    const again = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await again.connect({
      name: 'mac-1',
      nodeId: node.nodeId!,
      credential: node.credential!,
      supportedCommands: ALL_COMMANDS,
    });
    const started = Date.now();
    await cleanup.idle();
    expect(Date.now() - started).to.be.below(2_000);
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    expect((await device('a')).cleanupAttempts).to.equal(0);
    node = again;
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('a device unplugged during cleanup is cleaned again when it comes back', async () => {
    node.cleanupBehaviour = 'silent';
    await report(['a']);
    await endSession();
    void cleanup.sweep();
    const round = (await device('a')).cleanupId;
    await report([]);
    // Still owed a cleanup; only unreachable.
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    expect((await device('a')).connectionState).to.equal('DISCONNECTED');
    await cleanup.idle();
    // Not sent again while unplugged.
    const sent = node.cleanups.length;
    await cleanup.sweep();
    await cleanup.idle();
    expect(node.cleanups).to.have.length(sent);

    node.cleanupBehaviour = 'ok';
    await report(['a']);
    const back = await device('a');
    expect(back.lifecycleState).to.equal(DeviceState.CLEANUP);
    expect(back.cleanupId).to.not.equal(round);
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('a cleanup failure answered after an unplug does not quarantine the device', async () => {
    node.cleanupBehaviour = 'error';
    node.cleanupDelayMs = 300;
    await report(['a']);
    await endSession();
    await cleanup.sweep();
    // Unplugged while the Node is still working on it; the failure arrives afterwards.
    await report([]);
    await cleanup.idle();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    expect((await device('a')).connectionState).to.equal('DISCONNECTED');

    node.cleanupBehaviour = 'ok';
    node.cleanupDelayMs = 0;
    await report(['a']);
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    const history = await db.deviceStateEvent.findMany({
      where: { kind: 'lifecycle' },
      orderBy: { id: 'asc' },
    });
    expect(history.map((h: any) => h.cause)).to.not.include('cleanup.failed');
    expect(history[history.length - 1]).to.include({
      fromState: 'CLEANUP',
      toState: 'AVAILABLE',
      cause: 'cleanup.succeeded',
      actorType: 'system',
    });
  });

  it('a device the Node says is gone before it is reported missing is not quarantined', async () => {
    node.cleanupBehaviour = 'error';
    node.cleanupErrorCode = 'device_unreachable';
    await report(['a']);
    await endSession();
    await settle();
    // Still listed as connected: the Node reports an iPhone missing seconds after it left.
    expect((await device('a')).connectionState).to.equal('CONNECTED');
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);

    await report([]);
    node.cleanupBehaviour = 'ok';
    await report(['a']);
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('a device that was gone for a moment is really cleaned again, not answered from memory', async () => {
    node.cleanupBehaviour = 'error';
    node.cleanupErrorCode = 'device_unreachable';
    await report(['a']);
    await endSession();
    await settle();
    expect(node.cleanups).to.have.length(1);
    const first = (await device('a')).cleanupId;
    expect(first).to.be.a('string');

    // Back before its Node reported it missing. The Node repeats its stored answer to an id it
    // has seen, so only a new one runs the cleanup.
    node.cleanupBehaviour = 'ok';
    await settle();
    expect(node.cleanups).to.have.length(2);
    expect(node.cleanups[1].command_id).to.not.equal(node.cleanups[0].command_id);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('a device that stays unreachable while listed as connected is quarantined, still owing its cleanup', async () => {
    node.cleanupBehaviour = 'error';
    node.cleanupErrorCode = 'device_unreachable';
    await report(['a']);
    await endSession();
    await settle();
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
    expect((await device('a')).cleanupId).to.be.a('string');
    expect((await device('a')).stateReason).to.contain('device_unreachable');
  });

  it('a lease that ends while the device is unplugged still gets its cleanup', async () => {
    await report(['a']);
    const session = (await sessions.create(ME, ANDROID)) as AllocatedSession;
    await report([]);
    expect(await stateOf('a')).to.equal(DeviceState.LEASED);
    expect((await device('a')).connectionState).to.equal('DISCONNECTED');
    await sessions.end(session.sessionId, ORG);
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await cleanup.sweep();
    await cleanup.idle();
    expect(node.cleanups).to.have.length(0);

    await report(['a']);
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await settle();
    expect(node.cleanups).to.have.length(1);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('unquarantining a device whose cleanup failed cleans it again', async () => {
    node.cleanupBehaviour = 'error';
    await report(['a']);
    await endSession();
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);

    node.cleanupBehaviour = 'ok';
    expect(
      await new DeviceAdminService(db).unquarantine(ORG, await targetOf(db, ORG, 'a')),
    ).to.equal(DeviceState.CLEANUP);
    await settle();
    expect(node.cleanups).to.have.length(2);
    expect(node.cleanups[0].command_id).to.not.equal(node.cleanups[1].command_id);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('returns a still-reserved device to its reservation owner after cleanup', async () => {
    await report(['a']);
    await leases.reserve({ organizationId: ORG, udid: 'a', reservedBy: 'tester', ttlMs: 60_000 });
    await endSession();
    expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
    await settle();
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
  });

  it('after a restore, a free device is cleaned before anyone is given it', async () => {
    await report(['a']);
    await afterRestore();
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    // Owing a cleanup, it is not granted even before the sweep moves it.
    const waiting = await sessions.create(ME, ANDROID);
    expect(waiting.status).to.equal('QUEUED');
    await settle();
    expect(node.cleanups).to.have.length(1);
    const history = await db.deviceStateEvent.findMany({
      where: { cause: 'cleanup.owed' },
      orderBy: { id: 'asc' },
    });
    expect(history.map((e: any) => [e.fromState, e.toState])).to.deep.equal([
      [DeviceState.AVAILABLE, DeviceState.CLEANUP],
    ]);
    expect(await stateOf('a')).to.be.oneOf([DeviceState.AVAILABLE, DeviceState.LEASED]);
    expect((await device('a')).cleanupId).to.equal(null);
  });

  it('after a restore, a reserved device is cleaned and handed back to its reservation', async () => {
    await report(['a']);
    await leases.reserve({ organizationId: ORG, udid: 'a', reservedBy: 'tester', ttlMs: 60_000 });
    await afterRestore();
    await settle();
    expect(node.cleanups).to.have.length(1);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
  });

  it('after a restore, a lease the Node has outlived ends with a cleanup the Node accepts', async () => {
    await report(['a']);
    const session = (await sessions.create(ME, ANDROID)) as AllocatedSession;
    expect(session.status).to.equal('ALLOCATED');
    // The dump was taken now; afterwards the lab granted this phone 50 more leases, so the Node's
    // newest token is past everything the restored database knows.
    const seen = BigInt(session.fencingToken) + 50n;
    node.newestToken.set('a', seen);
    await afterRestore();
    // The restored lease runs out (its client is gone with the old Hub).
    await db.$executeRawUnsafe(
      `UPDATE device_leases SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 second'`,
    );
    await leases.expireDue();
    await settle();
    expect(node.cleanups).to.have.length(1);
    expect(BigInt(node.cleanups[0].fencing_token) > seen).to.equal(true);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    // And the next lease, granted under the moved sequence, is one the Node takes too.
    const next = (await sessions.create(ME, ANDROID)) as AllocatedSession;
    expect(next.status).to.equal('ALLOCATED');
    expect(BigInt(next.fencingToken) > seen).to.equal(true);
  });

  it('another Hub process does not send a round that is already in flight', async () => {
    node.cleanupBehaviour = 'ack-only';
    await report(['a']);
    await endSession();
    const first = newCleanup({ timeoutMs: 300 });
    void first.sweep();
    await sleep(50);
    const other = new DeviceCleanupService({ db, gateway, timeoutMs: 300, retryDelayMs: 0 });
    await other.sweep();
    await other.idle();
    expect(node.commands.filter((c) => c.command_type === 'device.cleanup')).to.have.length(1);
    await first.idle();
    expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
  });

  it('picks up a round whose claim ran out, as after a Hub died mid-cleanup', async () => {
    await report(['a']);
    await endSession();
    // Claimed by a process that is gone: the claim's time has passed without an answer.
    await db.$executeRawUnsafe(
      `UPDATE "Device" SET cleanup_not_before = (now() AT TIME ZONE 'utc') - interval '1 second'`,
    );
    await settle();
    expect(node.cleanups).to.have.length(1);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });
});
