/**
 * CPU and memory of Appium sessions (docs/adr/0035): the `metrics` block automation.start carries,
 * the batches a fake Node sends back, which ones the Hub believes, and the plugin-shaped read.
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
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import {
  LATE_BATCH_MS,
  MAX_BATCHES_PER_SESSION,
  SessionMetricsService,
} from '../../src/session/SessionMetricsService';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'metrics-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Session metrics (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let cleanup: DeviceCleanupService | undefined;
  let automation: AutomationService;
  let metrics: SessionMetricsService;
  let node: FakeNode;
  let now = Date.now();

  const wd = () => request(server);

  async function start(supportedCommands = [...COMMANDS, 'session.metrics']) {
    const app = express();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    metrics = new SessionMetricsService({ db, now: () => now });
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500, metrics });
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
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll', supportedCommands });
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
  const batches = () => db.sessionMetricBatch.findMany({ orderBy: { firstAt: 'asc' } });
  async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 50; i++) {
      if (await check()) return;
      await sleep(50);
    }
    throw new Error('timed out');
  }
  const sample = (at: number, extra: Record<string, unknown> = {}) => ({
    at,
    device_cpu_pct: 40,
    device_mem_mb: 2900,
    device_mem_total_mb: 5643.1,
    ...extra,
  });

  before(() => {
    testDb = createTestDb('session_metrics_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    now = Date.now();
    for (const table of [
      'sessionMetricBatch',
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
    await node?.crash();
    await automation?.close();
    await gateway?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('asks a sampling Node for metrics, with appPackage only when it is a package name', async () => {
    await start();
    const a = (await open({ 'appium:appPackage': 'com.example.app' }).expect(200)).body.value
      .sessionId;
    expect(startParams().metrics).to.deep.equal({ app_package: 'com.example.app' });
    await quit(a).expect(200);
    const b = (await open({ 'appium:appPackage': 'x; reboot' }).expect(200)).body.value.sessionId;
    expect(startParams().metrics).to.deep.equal({});
    await quit(b).expect(200);
    const c = (await open({ 'xenon:metrics': false }).expect(200)).body.value.sessionId;
    expect(startParams()).to.not.have.property('metrics');
    await quit(c).expect(200);
  });

  it('never asks a Node that does not list session.metrics', async () => {
    await start(COMMANDS);
    const id = (await open().expect(200)).body.value.sessionId;
    expect(startParams()).to.not.have.property('metrics');
    await quit(id).expect(200);
  });

  it("keeps a running session's batches on the Hub's clock and reads them in the plugin's shape", async () => {
    await start();
    await open({ 'appium:appPackage': 'com.example.app' }).expect(200);
    const sessionId = startParams().session_id as string;
    // The Node's clock runs 5 s behind the Hub's.
    const nodeNow = now - 5_000;
    node.send('session.metrics', {
      session_id: sessionId,
      device_udid: 'pixel',
      sent_at: nodeNow,
      samples: [
        sample(nodeNow - 2_000),
        sample(nodeNow, { app_cpu_pct: 5, app_mem_mb: 181.3, app_id: 'com.example.app' }),
      ],
    });
    await until(async () => (await batches()).length === 1);
    const view = await metrics.read('org_default', sessionId);
    expect(view!.samples.map((s) => s.t)).to.deep.equal([now - 2_000, now]);
    expect(view).to.deep.include({
      platform: 'android',
      intervalMs: 2_000,
      appId: 'com.example.app',
      recording: 'sampling',
      series: { deviceCpu: true, deviceMem: true, appCpu: true, appMem: true },
    });
    expect(view!.samples[1]).to.deep.equal({
      t: now,
      deviceCpu: 40,
      deviceMemMb: 2900,
      deviceMemTotalMb: 5643.1,
      appCpu: 5,
      appMemMb: 181.3,
      app: 'com.example.app',
    });
    const later = await metrics.read('org_default', sessionId, now - 1_000);
    expect(later!.samples).to.have.length(1);
    // Another organisation's read of it is no session at all.
    expect(await metrics.read('org_other', sessionId)).to.equal(null);
  });

  it("accepts the last batch just after the lease ends, then nothing; never another device's", async () => {
    await start();
    const id = (await open().expect(200)).body.value.sessionId;
    const sessionId = startParams().session_id as string;
    node.send('session.metrics', {
      session_id: sessionId,
      device_udid: 'not-attached',
      sent_at: now,
      samples: [sample(now)],
    });
    await quit(id).expect(200);
    node.send('session.metrics', {
      session_id: sessionId,
      device_udid: 'pixel',
      sent_at: now,
      samples: [sample(now)],
      final: true,
    });
    await until(async () => (await batches()).length === 1);
    expect((await batches())[0].final).to.equal(true);
    expect((await metrics.read('org_default', sessionId))!.recording).to.equal('stopped');

    now += LATE_BATCH_MS + 1_000;
    const outcome = await metrics.ingest(node.nodeId!, {
      session_id: sessionId,
      device_udid: 'pixel',
      sent_at: now,
      samples: [sample(now)],
    });
    expect(outcome).to.equal('unknown_session');
    expect(await batches()).to.have.length(1);
  });

  it('stops storing a session at its row limit, and sweeps old batches', async () => {
    await start();
    await open().expect(200);
    const sessionId = startParams().session_id as string;
    const device = await db.device.findFirst({ where: { udid: 'pixel' } });
    await db.sessionMetricBatch.createMany({
      data: Array.from({ length: MAX_BATCHES_PER_SESSION }, () => ({
        organizationId: 'org_default',
        sessionId,
        deviceId: device.id,
        firstAt: new Date(now),
        lastAt: new Date(now),
        samples: [],
        receivedAt: new Date(now - 40 * 86_400_000),
      })),
    });
    const outcome = await metrics.ingest(node.nodeId!, {
      session_id: sessionId,
      device_udid: 'pixel',
      sent_at: now,
      samples: [sample(now)],
    });
    expect(outcome).to.equal('full');
    expect(await metrics.sweep()).to.equal(MAX_BATCHES_PER_SESSION);
    expect(await batches()).to.have.length(0);
  });
});
