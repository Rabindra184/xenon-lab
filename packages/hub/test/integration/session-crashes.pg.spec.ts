/**
 * App crashes and ANRs of Appium sessions (docs/adr/0058): the `evidence.crashes` flag
 * automation.start carries, the `session.crash` messages a fake Node sends back, which ones the
 * Hub believes, and `GET /xenon/api/v1/sessions/:id/crashes`.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import type { Principal } from '../../src/auth/principal';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import {
  LATE_CRASH_MS,
  MAX_CRASHES_PER_SESSION,
  MAX_PROCESS_BYTES,
  MAX_SUMMARY_BYTES,
  SessionCrashService,
  isSessionApp,
  type SessionCrashRow,
} from '../../src/session/SessionCrashService';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'crashes-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const member = (orgId: string, scopes: Principal['scopes'] = 'all'): Principal => ({
  orgId,
  actor: { type: 'user', id: 'u1' },
  role: 'viewer',
  platformAdmin: false,
  scopes,
  via: 'key',
});

(TEST_DATABASE_URL ? describe : describe.skip)('Session crashes (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let cleanup: DeviceCleanupService | undefined;
  let automation: AutomationService;
  let crashes: SessionCrashService;
  let node: FakeNode;
  let other: FakeNode | null = null;
  let now = Date.now();
  let principal: Principal = member('org_default');
  let port = 0;
  /** Sessions the router's team visibility hides from the caller. */
  let hidden = new Set<string>();

  const wd = () => request(server);

  async function start() {
    const app = express();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    crashes = new SessionCrashService({ db, now: () => now });
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500, crashes });
    gateway.attach(server);
    // Every ended lease is cleaned before the device is free again (ADR-0013), as in the Hub.
    cleanup = new DeviceCleanupService({ db, gateway });
    cleanup.start(100);
    const sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      cleanup,
      queue: new SessionQueue(db),
      gateway,
      history: new SessionHistory(db),
    });
    // As the Hub does: a cleaned device serves whoever waits for one.
    cleanup.on('cleaned', () => void sessions.dispatch().catch(() => undefined));
    automation = new AutomationService({
      db,
      gateway,
      sessions,
      timeline: new CommandTimeline(db),
      history: new SessionHistory(db),
      startTimeoutMs: 3_000,
    });
    automation.attach(server);
    app.use(
      '/wd/hub',
      makeWebDriverRouter(
        automation,
        new PrincipalResolver({ bootstrapKey: API_KEY, devMode: false }),
      ),
    );
    app.use(
      '/xenon/api/v1/sessions',
      (req, _res, next) => {
        req.principal = principal;
        next();
      },
      makeV1SessionRouter(sessions, undefined, undefined, undefined, {
        crashes,
        visibility: { sessionHidden: async (_p: unknown, id: string) => hidden.has(id) } as any,
      }),
    );
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll', supportedCommands: COMMANDS });
    const stored = once(gateway, 'inventory');
    node.inventory([{ udid: 'pixel', capabilities: ['automation.start'] }] as any);
    await stored;
  }

  const open = (caps: Record<string, unknown> = {}) =>
    wd()
      .post('/wd/hub/session')
      .set('Authorization', BASIC)
      .send({
        capabilities: {
          alwaysMatch: { platformName: 'Android', 'xenon:queueTimeoutMs': 1_500, ...caps },
          firstMatch: [{}],
        },
      });
  const quit = (id: string) => wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC);
  const startParams = () =>
    node.commands.filter((c) => c.command_type === 'automation.start').at(-1)!.params;
  const rows = () => db.sessionCrash.findMany({ orderBy: { id: 'asc' } });
  async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await sleep(50);
    }
    throw new Error('timed out');
  }
  const crash = (sessionId: string, extra: Record<string, unknown> = {}) => ({
    session_id: sessionId,
    kind: 'crash',
    process: 'com.example.app',
    pid: 4242,
    at: now,
    summary:
      'java.lang.IllegalStateException: boom\n\tat com.example.app.Main.onCreate(Main.java:12)',
    source: 'logcat',
    ...extra,
  });
  /** An open session's id, with the app the capabilities name. */
  async function session(caps: Record<string, unknown> = {}) {
    const webdriverId = (await open(caps).expect(200)).body.value.sessionId as string;
    return { webdriverId, sessionId: startParams().session_id as string };
  }

  before(() => {
    testDb = createTestDb('session_crashes_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    now = Date.now();
    principal = member('org_default');
    hidden = new Set();
    for (const table of [
      'sessionCrash',
      'sessionCommand',
      'session',
      'sessionRequest',
      'deviceLease',
      'device',
      'node',
    ]) {
      await db[table].deleteMany();
    }
  });

  afterEach(async () => {
    cleanup?.stop();
    await cleanup?.idle();
    cleanup = undefined;
    await other?.crash();
    other = null;
    await node?.crash();
    await automation?.close();
    await gateway?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('asks the Node for crashes whenever device logs are on', async () => {
    await start();
    const a = await session();
    expect(startParams().evidence).to.deep.include({ device_logs: true, crashes: true });
    await quit(a.webdriverId).expect(200);
    const b = await session({ 'xenon:deviceLogs': false });
    expect(startParams().evidence).to.deep.include({ device_logs: false, crashes: false });
    await quit(b.webdriverId).expect(200);
  });

  it("keeps a crash from the device's Node, marking whether it is the session's app", async () => {
    await start();
    const { sessionId } = await session({ 'appium:appPackage': 'com.example.app' });
    node.send('session.crash', crash(sessionId, { at: now - 4_000 }));
    node.send(
      'session.crash',
      crash(sessionId, { kind: 'anr', process: 'com.example.app:remote', at: now - 3_000 }),
    );
    node.send('session.crash', crash(sessionId, { process: 'com.example.application', at: now }));
    node.send(
      'session.crash',
      crash(sessionId, { process: 'system_server', pid: undefined, at: now - 1_000 }),
    );
    await until(async () => (await rows()).length === 4);
    const list = await crashes.list('org_default', sessionId);
    expect(list.map((c) => [c.process, c.kind, c.app])).to.deep.equal([
      ['com.example.app', 'crash', true],
      ['com.example.app:remote', 'anr', true],
      ['system_server', 'crash', false],
      ['com.example.application', 'crash', false],
    ]);
    expect(list[0]).to.deep.include({
      pid: 4242,
      at: now - 4_000,
      source: 'logcat',
      artifact: null,
    });
    expect(list[0].summary).to.match(/^java\.lang\.IllegalStateException: boom\n/);
    expect(list[2].pid).to.equal(null);
    expect(list[0].id).to.be.a('string');
    // Another organisation's read of it is empty.
    expect(await crashes.list('org_other', sessionId)).to.deep.equal([]);
  });

  it('leaves app unknown when the session names no app', async () => {
    await start();
    const { sessionId } = await session();
    expect(await crashes.record(node.nodeId!, crash(sessionId) as any)).to.equal(true);
    expect((await crashes.list('org_default', sessionId))[0].app).to.equal(null);
  });

  it("matches an iPhone's process to its bundle id only by name, as the ruling says", () => {
    expect(isSessionApp('com.example.shop', 'com.example.shop')).to.equal(true);
    expect(isSessionApp('com.example.shop:service', 'com.example.shop')).to.equal(true);
    // An .ips report names the executable ("Shop"), not the bundle id: not matched.
    expect(isSessionApp('Shop', 'com.example.shop')).to.equal(false);
    expect(isSessionApp('Shop', null)).to.equal(null);
  });

  it("drops a crash from another Node, or for a session the Node's device does not hold", async () => {
    await start();
    const { sessionId } = await session({ 'appium:appPackage': 'com.example.app' });
    other = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await other.connect({ name: 'mac-2', enrollmentToken: 'enroll', supportedCommands: COMMANDS });
    const stored = once(gateway, 'inventory');
    other.inventory([{ udid: 'pixel-2', capabilities: ['automation.start'] }] as any);
    await stored;
    expect(await crashes.record(other.nodeId!, crash(sessionId) as any)).to.equal(false);
    expect(await crashes.record(node.nodeId!, crash('no-such-session') as any)).to.equal(false);
    // Through the gateway too: the other Node's message is ignored, the connection kept.
    other.send('session.crash', crash(sessionId));
    node.send('session.crash', crash(sessionId, { process: 'marker' }));
    await until(async () => (await rows()).length === 1);
    await sleep(200);
    expect((await rows()).map((r: any) => r.process)).to.deep.equal(['marker']);
  });

  it('accepts crashes for 15 minutes after the lease ends, then none', async () => {
    await start();
    const { webdriverId, sessionId } = await session();
    await quit(webdriverId).expect(200);
    now += LATE_CRASH_MS - 5_000;
    expect(await crashes.record(node.nodeId!, crash(sessionId) as any)).to.equal(true);
    now += 10_000;
    expect(await crashes.record(node.nodeId!, crash(sessionId) as any)).to.equal(false);
    expect(await rows()).to.have.length(1);
  });

  it('keeps at most 50 per session, even when they arrive together', async () => {
    await start();
    const { sessionId } = await session();
    // A Node stores its crashes one at a time; only the last few race, across the cap. Ten at
    // once, not sixty: each is an interactive transaction holding a pooled connection.
    const before = MAX_CRASHES_PER_SESSION - 5;
    for (let i = 0; i < before; i++) {
      expect(await crashes.record(node.nodeId!, crash(sessionId, { at: now + i }) as any)).to.be
        .true;
    }
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        crashes.record(node.nodeId!, crash(sessionId, { at: now + before + i }) as any),
      ),
    );
    expect(outcomes.filter(Boolean)).to.have.length(MAX_CRASHES_PER_SESSION - before);
    expect(await rows()).to.have.length(MAX_CRASHES_PER_SESSION);
    expect(await crashes.record(node.nodeId!, crash(sessionId) as any)).to.equal(false);
  });

  it('cuts the summary at a line and the process at a character, by bytes', async () => {
    await start();
    const { sessionId } = await session();
    const line = `${'é'.repeat(99)}\n`; // 199 bytes
    const summary = `head\u0000\n${line.repeat(60)}`;
    const process = 'ü'.repeat(200); // 400 bytes
    expect(await crashes.record(node.nodeId!, crash(sessionId, { summary, process }) as any)).to.be
      .true;
    const [row] = await crashes.list('org_default', sessionId);
    expect(Buffer.byteLength(row.summary)).to.be.at.most(MAX_SUMMARY_BYTES);
    const clean = summary.replace('\u0000', '');
    expect(clean.startsWith(row.summary)).to.equal(true);
    expect(clean[row.summary.length]).to.equal('\n');
    expect(row.process).to.equal('ü'.repeat(MAX_PROCESS_BYTES / 2));
  });

  it('tells a listener of each stored crash, and a failing listener changes nothing', async () => {
    await start();
    const { sessionId } = await session();
    const heard: [string, SessionCrashRow][] = [];
    crashes.onRecorded(() => {
      throw new Error('listener broke');
    });
    crashes.onRecorded((id, row) => {
      heard.push([id, row]);
    });
    expect(await crashes.record(node.nodeId!, crash(sessionId) as any)).to.equal(true);
    expect(heard).to.have.length(1);
    expect(heard[0][0]).to.equal(sessionId);
    expect(heard[0][1]).to.deep.equal((await crashes.list('org_default', sessionId))[0]);
  });

  it('answers GET /:sessionId/crashes oldest first, with artifacts:read, in its organisation', async () => {
    await start();
    const { sessionId } = await session({ 'appium:appPackage': 'com.example.app' });
    await crashes.record(node.nodeId!, crash(sessionId, { at: now }) as any);
    await crashes.record(
      node.nodeId!,
      crash(sessionId, {
        kind: 'anr',
        at: now - 1_000,
        source: 'ios_crash_report',
        artifact: 'Shop-2026-12-02-005759.ips',
      }) as any,
    );
    const res = await request(server)
      .get(`/xenon/api/v1/sessions/${sessionId}/crashes`)
      .expect(200);
    expect(res.body.crashes.map((c: any) => [c.kind, c.at, c.app, c.artifact])).to.deep.equal([
      ['anr', now - 1_000, true, 'Shop-2026-12-02-005759.ips'],
      ['crash', now, true, null],
    ]);
    expect(res.body.crashes[0]).to.have.keys([
      'id',
      'kind',
      'process',
      'pid',
      'app',
      'at',
      'summary',
      'source',
      'artifact',
    ]);
    await request(server).get('/xenon/api/v1/sessions/no-such-session/crashes').expect(404);
    // A session on a device hidden from the caller is unknown, as a missing one is.
    hidden.add(sessionId);
    const onHidden = await request(server).get(`/xenon/api/v1/sessions/${sessionId}/crashes`);
    const onMissing = await request(server).get('/xenon/api/v1/sessions/no-such-session/crashes');
    expect(onHidden.status).to.equal(404);
    expect(onHidden.body).to.deep.equal(onMissing.body);
    hidden.clear();
    principal = member('org_other');
    await request(server).get(`/xenon/api/v1/sessions/${sessionId}/crashes`).expect(404);
    principal = member('org_default', ['devices:read']);
    await request(server).get(`/xenon/api/v1/sessions/${sessionId}/crashes`).expect(403);
  });
});
