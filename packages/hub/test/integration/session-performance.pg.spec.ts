/**
 * Performance thresholds and trends (docs/adr/0035, PERF-011/012): `xenon:performanceThresholds`
 * checked at the start, the roll-up when a session's last batch arrives (or the sweep, when it
 * never does), `xenon: assertPerformance` while a test runs, the flags in session history and the
 * trends by day and by build. Skipped unless XENON_TEST_DATABASE_URL is set.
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
import { SessionMetricsService } from '../../src/session/SessionMetricsService';
import { QUIET_MS, SessionPerformance } from '../../src/session/SessionPerformance';
import { RunHistory } from '../../src/session/RunHistory';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'performance-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const ORG = 'org_default';
const APP = { 'appium:appPackage': 'com.example.app' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Session performance (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let cleanup: DeviceCleanupService | undefined;
  let automation: AutomationService;
  let metrics: SessionMetricsService;
  let performance: SessionPerformance;
  let node: FakeNode;
  let now = Date.now();

  const wd = () => request(server);

  async function start(supportedCommands = [...COMMANDS, 'session.metrics']) {
    const app = express();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    performance = new SessionPerformance({ db, now: () => now });
    metrics = new SessionMetricsService({ db, now: () => now, performance });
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
      performance,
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
  const execute = (id: string, args: unknown[] = []) =>
    wd()
      .post(`/wd/hub/session/${id}/execute/sync`)
      .set('Authorization', BASIC)
      .send({ script: 'xenon: assertPerformance', args });
  const lastStart = () => node.commands.filter((c) => c.command_type === 'automation.start').at(-1);
  const startParams = () => lastStart()!.params;
  const sample = (at: number, appCpu: number, appMem: number) => ({
    at,
    device_cpu_pct: 40,
    device_mem_mb: 2900,
    device_mem_total_mb: 5643.1,
    app_cpu_pct: appCpu,
    app_mem_mb: appMem,
    app_id: 'com.example.app',
  });
  /** Samples of app CPU `cpus`, 2 s apart, ending now. */
  const send = (sessionId: string, cpus: number[], final = false) =>
    metrics.ingest(node.nodeId!, {
      session_id: sessionId,
      device_udid: 'pixel',
      sent_at: now,
      samples: cpus.map((c, i) => sample(now - (cpus.length - 1 - i) * 2_000, c, 200 + c)),
      ...(final ? { final: true } : {}),
    });
  const row = (sessionId: string) => db.sessionPerformance.findUnique({ where: { sessionId } });
  async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 50; i++) {
      if (await check()) return;
      await sleep(50);
    }
    throw new Error('timed out');
  }
  /** One whole session: opened, sampled, quit, its last batch stored. */
  async function run(caps: Record<string, unknown>, cpus: number[]) {
    const appiumId = (await open(caps).expect(200)).body.value.sessionId;
    const sessionId = startParams().session_id as string;
    expect(await send(sessionId, cpus.slice(0, -1))).to.equal('stored');
    await quit(appiumId).expect(200);
    expect(await send(sessionId, cpus.slice(-1), true)).to.equal('stored');
    return sessionId;
  }

  before(() => {
    testDb = createTestDb('session_performance_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    now = Date.now();
    for (const table of [
      'sessionPerformance',
      'sessionMetricBatch',
      'sessionCommand',
      'session',
      'build',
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

  it('refuses limits it cannot read, or with sampling off, before any device is leased', async () => {
    await start();
    const bad = await open({ 'xenon:performanceThresholds': { appCpu: { median: 50 } } }).expect(
      400,
    );
    expect(bad.body.value.message).to.match(/max, avg, p95/);
    await open({ 'xenon:performanceThresholds': { battery: 5 } }).expect(400);
    await open({ 'xenon:performanceThresholds': { appCpu: 150 } }).expect(400);
    const off = await open({
      'xenon:performanceThresholds': { appCpu: 80 },
      'xenon:metrics': false,
    }).expect(400);
    expect(off.body.value.message).to.match(/xenon:metrics false/);
    expect(node.commands.filter((c) => c.command_type === 'lease.grant')).to.have.length(0);
  });

  it('refuses app limits on a session that names no app, and keeps device limits', async () => {
    await start();
    const res = await open({ 'xenon:performanceThresholds': { appMemMb: 300 } }).expect(400);
    expect(res.body.value.message).to.match(/appium:appPackage \(Android\) or appium:bundleId/);
    // An iPhone names its app by bundle id; a package name is not one.
    await open({
      platformName: 'iOS',
      'appium:appPackage': 'com.example.app',
      'xenon:performanceThresholds': { appCpu: 50 },
    }).expect(400);
    const id = (await open({ 'xenon:performanceThresholds': { deviceCpu: 50 } }).expect(200)).body
      .value.sessionId;
    await quit(id).expect(200);
  });

  it('counts only the most-sampled app as the app, when the session followed the app in front', async () => {
    await start();
    const appiumId = (await open().expect(200)).body.value.sessionId;
    const sessionId = startParams().session_id as string;
    const shot = (at: number, cpu: number, app: string) => ({
      at,
      device_cpu_pct: 40,
      app_cpu_pct: cpu,
      app_mem_mb: 100,
      app_id: app,
    });
    await metrics.ingest(node.nodeId!, {
      session_id: sessionId,
      device_udid: 'pixel',
      sent_at: now,
      samples: [
        shot(now - 8_000, 10, 'com.example.app'),
        shot(now - 6_000, 80, 'com.android.camera2'),
        shot(now - 4_000, 20, 'com.example.app'),
        shot(now - 2_000, 30, 'com.example.app'),
      ],
    });
    await quit(appiumId).expect(200);
    expect(await performance.summarize(ORG, sessionId)).to.equal('none');
    expect(await row(sessionId)).to.deep.include({
      appId: 'com.example.app',
      appCpuN: 3,
      appCpuPeak: 30,
      deviceCpuN: 4,
    });
    const judged = await performance.assert(ORG, sessionId, { appCpu: { max: 50 } });
    expect(judged!.verdict).to.equal('passed');
  });

  it('writes limits onto a row the sweep made before the session had them', async () => {
    await start();
    const appiumId = (await open(APP).expect(200)).body.value.sessionId;
    const sessionId = startParams().session_id as string;
    await send(sessionId, [10, 90]);
    await performance.summarize(ORG, sessionId);
    expect((await row(sessionId)).verdict).to.equal('none');
    await performance.expect(ORG, sessionId, { appCpu: { max: 50 } });
    await quit(appiumId).expect(200);
    expect(await send(sessionId, [20], true)).to.equal('stored');
    expect(await row(sessionId)).to.deep.include({ verdict: 'breached' });
  });

  it('starts no session with limits on a Node that does not sample', async () => {
    await start(COMMANDS);
    const res = await open({ 'xenon:performanceThresholds': { appCpu: 80 }, ...APP }).expect(500);
    expect(res.body.value.message).to.match(/does not sample/);
    expect(lastStart()).to.equal(undefined);
    expect(await db.sessionPerformance.count()).to.equal(0);
  });

  it('judges a session when its last batch arrives, and flags it in its history', async () => {
    await start();
    const sessionId = await run(
      {
        'appium:appPackage': 'com.example.app',
        'xenon:build': 'nightly-1',
        'xenon:performanceThresholds': { appCpu: { max: 50, avg: 40 }, appMemMb: 400 },
      },
      [10, 20, 90, 30],
    );
    const judged = await row(sessionId);
    expect(judged).to.deep.include({
      organizationId: ORG,
      verdict: 'breached',
      platform: 'android',
      appId: 'com.example.app',
      samples: 4,
      appCpuN: 4,
      appCpuSum: 150,
      appCpuPeak: 90,
    });
    expect(judged.checks).to.deep.equal([
      { metric: 'appCpu', stat: 'max', limit: 50, value: 90, breached: true },
      { metric: 'appCpu', stat: 'avg', limit: 40, value: 37.5, breached: false },
      { metric: 'appMemMb', stat: 'max', limit: 400, value: 290, breached: false },
    ]);
    const view = await performance.verdictOf(ORG, sessionId);
    expect(view!.verdict).to.equal('breached');
    expect(await performance.verdictOf('org_other', sessionId)).to.equal(null);

    // A second session of the same build, within its limits.
    const within = await run(
      { 'xenon:build': 'nightly-1', 'xenon:performanceThresholds': { deviceCpu: 50 } },
      [5, 5],
    );
    expect((await row(within)).verdict).to.equal('passed');

    const runs = new RunHistory(db);
    const listed = await runs.list(ORG);
    expect(listed.sessions.map((s) => [s.id, s.performance])).to.have.deep.members([
      [sessionId, 'breached'],
      [within, 'passed'],
    ]);
    expect((await runs.list(ORG, { overLimit: true })).sessions.map((s) => s.id)).to.deep.equal([
      sessionId,
    ]);
    expect((await runs.summary(ORG, {})).current.overLimit).to.equal(1);
    expect((await runs.build(ORG, 'nightly-1'))!.overLimit).to.equal(1);
    expect((await runs.builds(ORG)).builds[0].overLimit).to.equal(1);
  });

  it('answers xenon: assertPerformance with an error over a limit, and never without one', async () => {
    await start();
    const appiumId = (
      await open({ 'xenon:performanceThresholds': { appCpu: { max: 50 } }, ...APP }).expect(200)
    ).body.value.sessionId;
    const sessionId = startParams().session_id as string;

    // Nothing stored yet: answered, not failed.
    const early = await execute(appiumId).expect(200);
    expect(early.body.value).to.deep.include({ verdict: 'no_data', samples: 0 });

    await send(sessionId, [10, 30]);
    const within = await execute(appiumId).expect(200);
    expect(within.body.value.verdict).to.equal('passed');

    // Its own limits, given in the call, win over the session's.
    const over = await execute(appiumId, [{ appCpu: { max: 20 } }]).expect(500);
    expect(over.body.value.error).to.equal('unknown error');
    expect(over.body.value.message).to.equal('Performance over its limit: appCpu max 30 > 20');
    await execute(appiumId, [{ appCpu: 'high' }]).expect(400);
    await quit(appiumId).expect(200);

    const timeline = await db.sessionCommand.findMany({ where: { sessionId } });
    expect(timeline.map((c: any) => c.name)).to.include.members([
      'performance: no_data',
      'performance: passed',
      'performance: breached',
    ]);
    // Only the breach failed the test's command, and its entry says so, as the reply did.
    const entry = (name: string) => timeline.find((c: any) => c.name === name);
    expect(entry('performance: breached')).to.include({
      kind: 'step',
      status: 500,
      error: 'unknown error',
    });
    expect(entry('performance: passed')).to.include({ status: null, error: null });
  });

  it('refuses xenon: assertPerformance with no limits at all', async () => {
    await start();
    const appiumId = (await open().expect(200)).body.value.sessionId;
    const res = await execute(appiumId).expect(400);
    expect(res.body.value.message).to.match(/takes limits/);
    await quit(appiumId).expect(200);
  });

  it('rolls up a session whose last batch never came, and judges a silent one no_data', async () => {
    await start();
    const sampled = (
      await open({ 'xenon:performanceThresholds': { appCpu: 50 }, ...APP }).expect(200)
    ).body.value.sessionId;
    const sampledId = startParams().session_id as string;
    await send(sampledId, [10, 20]);
    await quit(sampled).expect(200);

    const silent = (
      await open({ 'xenon:performanceThresholds': { appCpu: 50 }, ...APP }).expect(200)
    ).body.value.sessionId;
    const silentId = startParams().session_id as string;
    await quit(silent).expect(200);

    // Not yet: the batches have not been quiet long enough.
    expect(await performance.sweep()).to.equal(0);
    expect((await row(sampledId)).verdict).to.equal('pending');

    now += QUIET_MS + 60_000;
    expect(await performance.sweep()).to.equal(2);
    expect((await row(sampledId)).verdict).to.equal('passed');
    const judged = await row(silentId);
    expect(judged.verdict).to.equal('no_data');
    expect(judged.checks).to.deep.equal([
      { metric: 'appCpu', stat: 'max', limit: 50, value: null, breached: false },
    ]);
    // Nothing new since: nothing to do.
    expect(await performance.sweep()).to.equal(0);
  });

  it('rolls a session up again when a batch stored beside its last one was missed', async () => {
    await start();
    const sessionId = await run(
      { 'xenon:performanceThresholds': { appCpu: 50 }, ...APP },
      [10, 20],
    );
    expect(await row(sessionId)).to.deep.include({ verdict: 'passed', samples: 2 });
    // A batch committed after the roll-up read, stamped before the last batch.
    const judged = await row(sessionId);
    const device = await db.device.findFirst({ where: { udid: 'pixel' } });
    await db.sessionMetricBatch.create({
      data: {
        organizationId: ORG,
        sessionId,
        deviceId: device.id,
        firstAt: new Date(now),
        lastAt: new Date(now),
        receivedAt: new Date(judged.summarizedAt.getTime() - 1_000),
        samples: [{ t: now, deviceCpu: 40, appCpu: 95, appMemMb: 300, app: 'com.example.app' }],
      },
    });
    now += QUIET_MS + 60_000;
    expect(await performance.sweep()).to.equal(1);
    expect(await row(sessionId)).to.deep.include({ verdict: 'breached', samples: 3 });
  });

  it('reads only batches newer than its last complete run, and a day back after a restart', async () => {
    await start();
    const appiumId = (await open().expect(200)).body.value.sessionId;
    const sessionId = startParams().session_id as string;
    await quit(appiumId).expect(200);
    // A complete run with nothing to do: everything quiet before now - QUIET_MS is covered.
    expect(await performance.sweep()).to.equal(0);
    const device = await db.device.findFirst({ where: { udid: 'pixel' } });
    await db.sessionMetricBatch.create({
      data: {
        organizationId: ORG,
        sessionId,
        deviceId: device.id,
        firstAt: new Date(now),
        lastAt: new Date(now),
        receivedAt: new Date(now - QUIET_MS - 60_000),
        samples: [{ t: now, deviceCpu: 40 }],
      },
    });
    expect(await performance.sweep()).to.equal(0);
    expect(await row(sessionId)).to.equal(null);
    // A Hub that starts looks a day back.
    const restarted = new SessionPerformance({ db, now: () => now });
    expect(await restarted.sweep()).to.equal(1);
    expect(await row(sessionId)).to.deep.include({ verdict: 'none', samples: 1 });
  });

  it('keeps a session without limits for trends, by day and by build, within the team scope', async () => {
    await start();
    const a = await run({ 'xenon:build': 'b1', 'appium:appPackage': 'com.example.app' }, [10, 30]);
    const b = await run({ 'xenon:build': 'b2', 'appium:appPackage': 'com.example.app' }, [50, 70]);
    expect((await row(a)).verdict).to.equal('none');
    expect((await row(b)).verdict).to.equal('none');

    const byBuild = await performance.trends(ORG, {}, { by: 'build', appId: 'com.example.app' });
    expect(byBuild.points.map((p) => [p.key, p.sessions, p.series.appCpu])).to.deep.equal([
      ['b1', 1, { avg: 20, p95: 29, peak: 30 }],
      ['b2', 1, { avg: 60, p95: 69, peak: 70 }],
    ]);
    expect(byBuild.apps).to.deep.equal([
      { appId: 'com.example.app', platform: 'android', sessions: 2 },
    ]);

    const byDay = await performance.trends(
      ORG,
      { since: new Date(now - 86_400_000) },
      { by: 'day', platform: 'android' },
    );
    expect(byDay.points).to.have.length(1);
    expect(byDay.points[0]).to.deep.include({ sessions: 2, overLimit: 0 });
    // Sample-weighted: (10 + 30 + 50 + 70) / 4.
    expect(byDay.points[0].series.appCpu.avg).to.equal(40);
    expect(byDay.points[0].series.deviceCpu).to.deep.equal({ avg: 40, p95: 40, peak: 40 });

    // A caller who may not see the device sees no trend from it.
    const hidden = await performance.trends(
      ORG,
      { scope: { hidden: ['pixel'], actorType: 'user', actorId: 'someone-else' } },
      { by: 'build' },
    );
    expect(hidden.points).to.deep.equal([]);
    expect(hidden.apps).to.deep.equal([]);
    expect((await performance.trends('org_other', {}, { by: 'build' })).points).to.deep.equal([]);
  });
});
