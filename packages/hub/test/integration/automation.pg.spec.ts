/**
 * Appium sessions through the Hub's WebDriver endpoint: a fake Node runs a fake Appium behind a
 * tunnel. Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { DeviceState } from '@xenon-device-management/core';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  AutomationService,
  SIMULATOR_SETTLE_ALLOWANCE_MS,
  capabilitiesForDevice,
  mergeCapabilities,
} from '../../src/automation/AutomationService';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { StreamTokens } from '../../src/auth/StreamTokens';
import { BOOTSTRAP_PRINCIPAL } from '../../src/auth/principal';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { CommandTimeline, failureScreenshotRequestId } from '../../src/automation/CommandTimeline';
import { DeviceLogService } from '../../src/session/DeviceLogService';
import { FakeNode } from '../support/FakeNode';
import sharp from 'sharp';
import { VisionCommands } from '../../src/vision/VisionCommands';
import { NO_PROVIDER } from '../../src/vision/visionAi';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'wd-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const ANDROID = { capabilities: { alwaysMatch: { platformName: 'Android' }, firstMatch: [{}] } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Automation through the Hub (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let automation: AutomationService;
    let node: FakeNode;
    let timeline: CommandTimeline;
    let tokens: StreamTokens;
    /** False once the key a WebDriver token stands on has been revoked. */
    let keyLives = true;
    let publicUrl: string | null = null;
    let leasedSessions: LeasedSessionService;
    // Every ended session's device is cleaned before it is free again (ADR-0013).
    let cleanup: DeviceCleanupService | undefined;
    // Off once a test ends: a session ended late must not sweep tables a later test dropped.
    let cleaning = false;

    const wd = () => request(server);
    const stateOf = async (udid: string) => {
      // Finish any cleanup round first: a device is only back once its Node has wiped it.
      await cleanup?.sweep();
      await cleanup?.idle();
      return (await db.device.findFirst({ where: { udid } })).lifecycleState;
    };
    const commandsOf = (type: string) => node.commands.filter((c) => c.command_type === type);

    async function start(
      options: Partial<ConstructorParameters<typeof AutomationService>[0]> = {},
      supportedCommands?: string[],
    ) {
      const app = express();
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
      gateway.attach(server);
      const leases = new LeaseService(db);
      cleanup?.stop(); // a test that starts twice keeps one sweeping service, not two
      cleanup = new DeviceCleanupService({ db, gateway, retryDelayMs: 50 });
      const sessions = new LeasedSessionService({
        leases,
        queue: new SessionQueue(db),
        gateway,
        history: new SessionHistory(db),
        cleanup: { kick: () => (cleaning ? cleanup?.kick() : undefined) },
      });
      // As the Hub does: a cleaned device serves whoever waits for one.
      cleanup.on('cleaned', () => void sessions.dispatch().catch(() => undefined));
      cleanup.start(50);
      cleaning = true;
      timeline = new CommandTimeline(db);
      leasedSessions = sessions;
      automation = new AutomationService({
        db,
        gateway,
        sessions,
        timeline,
        history: new SessionHistory(db),
        startTimeoutMs: 3_000,
        ...options,
      });
      automation.attach(server);
      app.use(
        '/wd/hub',
        makeWebDriverRouter(
          automation,
          new PrincipalResolver({
            bootstrapKey: API_KEY,
            devMode: false,
            streamTokens: tokens,
            minters: {
              keyById: async () => (keyLives ? BOOTSTRAP_PRINCIPAL : null),
              sessionById: async () => null,
              user: async () => null,
            },
          }),
          undefined,
          publicUrl,
        ),
      );
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await node.connect({ name: 'mac-1', enrollmentToken: 'enroll', supportedCommands });
      const stored = once(gateway, 'inventory');
      node.inventory([{ udid: 'pixel', os_version: '17' }]);
      await stored;
    }

    before(() => {
      testDb = createTestDb('automation_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      tokens = new StreamTokens(['w'.repeat(32)]);
      keyLives = true;
      publicUrl = null;
      await db.session.deleteMany();
      await db.sessionCommand.deleteMany();
      await db.artifact.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
    });

    afterEach(async () => {
      await node?.crash();
      await automation?.close();
      // After the last session has ended: nothing kicks a sweep once the tables are gone.
      cleaning = false;
      cleanup?.stop();
      await cleanup?.idle();
      await gateway?.close();
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    it('runs a WebDriver session on a leased device and frees it on quit', async () => {
      await start();
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      const sessionId = created.body.value.sessionId;
      expect(sessionId).to.equal('appium-1');
      expect(created.body.value.capabilities).to.include({
        platformName: 'Android',
        'appium:udid': 'pixel',
        'appium:automationName': 'UiAutomator2',
      });
      expect(await stateOf('pixel')).to.equal(DeviceState.LEASED);
      const [grant] = commandsOf('lease.grant');
      const [startCmd] = commandsOf('automation.start');
      expect(startCmd.fencing_token).to.equal(grant.fencing_token);

      const source = await wd()
        .get(`/wd/hub/session/${sessionId}/source`)
        .set('Authorization', BASIC)
        .expect(200);
      expect(source.body.value).to.contain('Settings');
      // Appium's errors reach the client unchanged.
      const missing = await wd()
        .post(`/wd/hub/session/${sessionId}/element`)
        .set('Authorization', BASIC)
        .send({ using: 'id', value: 'nope' })
        .expect(404);
      expect(missing.body.value.error).to.equal('no such element');

      await wd().delete(`/wd/hub/session/${sessionId}`).set('Authorization', BASIC).expect(200);
      expect(commandsOf('automation.stop')).to.have.length(1);
      expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
      expect(node.tunnels.size).to.equal(0);
      const history = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
      expect(history.status).to.equal('success');
      expect(history.sessionCapabilities).to.contain('appium-1');
      expect(node.tunnelRequests.map((r) => `${r.method} ${r.path}`)).to.deep.equal([
        'POST /session',
        'GET /session/appium-1/source',
        'POST /session/appium-1/element',
        'DELETE /session/appium-1',
      ]);
      await wd().get(`/wd/hub/session/${sessionId}/source`).set('Authorization', BASIC).expect(404);
    });

    it('answers an emulator-only mobile: script on a real phone itself, never reaching Appium (ADR-0055)', async () => {
      await start();
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      const sessionId = created.body.value.sessionId;
      const refused = await wd()
        .post(`/wd/hub/session/${sessionId}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'mobile: fingerprint', args: [{ fingerprintId: 1 }] })
        .expect(500);
      expect(refused.body.value.error).to.equal('unsupported operation');
      expect(refused.body.value.message).to.contain('Android emulators only');
      expect(node.tunnelRequests.map((r) => r.path)).to.not.include(
        `/session/${sessionId}/execute/sync`,
      );
      await wd().delete(`/wd/hub/session/${sessionId}`).set('Authorization', BASIC).expect(200);
    });

    it('installs no app on a simulator whose Node did not opt in, at the start or by script (ADR-0039)', async () => {
      await start();
      const SIM_CAPS = [
        'automation.start',
        'stream.open',
        'app.uninstall',
        'app.launch',
        'app.terminate',
      ];
      const reported = (extra: string[]) => {
        const stored = once(gateway, 'inventory');
        node.inventory([
          { udid: 'pixel', os_version: '17' },
          {
            udid: 'sim-1',
            platform: 'ios',
            os_version: '18.2',
            device_type: 'simulator',
            capabilities: [...SIM_CAPS, ...extra],
          },
        ]);
        return stored;
      };
      await reported([]);
      const ios = (extra: Record<string, unknown> = {}) => ({
        capabilities: {
          alwaysMatch: { platformName: 'iOS', 'appium:udid': 'sim-1', ...extra },
          firstMatch: [{}],
        },
      });
      const refused = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ios({ 'appium:app': '/builds/Shop.app' }))
        .expect(500);
      expect(refused.body.value.error).to.equal('session not created');
      expect(refused.body.value.message).to.contain('XENON_SIMULATOR_APP_INSTALL');
      expect(commandsOf('automation.start'), 'Appium never started').to.have.length(0);
      const otherApps = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ios({ 'appium:otherApps': '["/builds/Helper.app"]' }))
        .expect(500);
      expect(otherApps.body.value.error).to.equal('session not created');
      // The same app asked for inside `appium:options`, or without the prefix, is refused too.
      for (const spelled of [
        { 'appium:options': { app: 'https://example.test/Evil.app.zip' } },
        { app: '/builds/Shop.app' },
      ]) {
        const other = await wd()
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .send(ios(spelled))
          .expect(500);
        expect(other.body.value.error, JSON.stringify(spelled)).to.equal('session not created');
      }
      expect(commandsOf('automation.start'), 'Appium never started').to.have.length(0);
      expect(await stateOf('sim-1')).to.not.equal(DeviceState.LEASED);

      // Without an app it runs, but `mobile: installApp` and the install route never reach Appium.
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ios())
        .expect(200);
      const id = created.body.value.sessionId;
      const sent = node.tunnelRequests.length;
      const script = await wd()
        .post(`/wd/hub/session/${id}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'mobile: installApp', args: [{ app: '/builds/Shop.app' }] })
        .expect(500);
      expect(script.body.value.error).to.equal('unsupported operation');
      await wd()
        .post(`/wd/hub/session/${id}/appium/device/install_app`)
        .set('Authorization', BASIC)
        .send({ appPath: '/builds/Shop.app' })
        .expect(500);
      expect(node.tunnelRequests.length, 'nothing forwarded').to.equal(sent);
      await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);

      // A Node that opted in lists app.install for the simulator: Appium may install.
      await reported(['app.install']);
      const allowed = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ios({ 'appium:app': '/builds/Shop.app' }))
        .expect(200);
      const allowedId = allowed.body.value.sessionId;
      await wd()
        .post(`/wd/hub/session/${allowedId}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'mobile: installApp', args: [{ app: '/builds/Shop.app' }] });
      expect(node.tunnelRequests.map((r) => r.path)).to.include(
        `/session/${allowedId}/execute/sync`,
      );
      await wd().delete(`/wd/hub/session/${allowedId}`).set('Authorization', BASIC).expect(200);
    });

    it("waits longer for a simulator's automation.start than the Node's settle wait, and no longer for any other device", async () => {
      // The Rust Node holds a simulator's automation.start for up to SETTLE_WAIT (160 s,
      // crates/xenon-node/src/hub.rs) before it starts Appium (docs/adr/0039).
      const NODE_SETTLE_WAIT_MS = 160_000;
      await start();
      const stored = once(gateway, 'inventory');
      node.inventory([
        { udid: 'pixel', os_version: '17' },
        {
          udid: '6F1C2B9E-0D4A-4E57-9B3C-1A2B3C4D5E6F',
          platform: 'ios',
          os_version: '18.2',
          device_type: 'simulator',
        },
      ]);
      await stored;
      const allowedMs = (command: any) => Date.parse(command.deadline) - Date.now();

      const real = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      expect(allowedMs(commandsOf('automation.start')[0])).to.be.at.most(3_000);
      await wd()
        .delete(`/wd/hub/session/${real.body.value.sessionId}`)
        .set('Authorization', BASIC)
        .expect(200);

      const simulator = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({
          capabilities: {
            alwaysMatch: { platformName: 'iOS', 'xenon:deviceType': 'simulator' },
            firstMatch: [{}],
          },
        })
        .expect(200);
      const [, simulatorStart] = commandsOf('automation.start');
      expect(simulatorStart.device_udid).to.equal('6F1C2B9E-0D4A-4E57-9B3C-1A2B3C4D5E6F');
      // The start's own budget (3 s here) on top of the whole of the Node's settle wait.
      expect(allowedMs(simulatorStart)).to.be.greaterThan(NODE_SETTLE_WAIT_MS + 3_000);
      expect(allowedMs(simulatorStart)).to.be.at.most(3_000 + SIMULATOR_SETTLE_ALLOWANCE_MS);
      await wd()
        .delete(`/wd/hub/session/${simulator.body.value.sessionId}`)
        .set('Authorization', BASIC)
        .expect(200);
    });

    it("traces a session and its commands in the test's own trace (ADR-0040)", async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      trace.setGlobalTracerProvider(provider);
      try {
        await start();
        const trace0 = '4bf92f3577b34da6a3ce929d0e0e4736';
        const created = await wd()
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .set('traceparent', `00-${trace0}-00f067aa0ba902b7-01`)
          .send(ANDROID)
          .expect(200);
        const id = created.body.value.sessionId;
        await wd().get(`/wd/hub/session/${id}/source`).set('Authorization', BASIC).expect(200);
        await wd()
          .post(`/wd/hub/session/${id}/element`)
          .set('Authorization', BASIC)
          .send({ using: 'id', value: 'nope' })
          .expect(404);
        await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);
        const spans = exporter.getFinishedSpans();
        const named = (n: string) => spans.filter((s) => s.name === n);
        const [session] = named('xenon.session');
        const [create] = named('xenon.session.create');
        expect(session.spanContext().traceId).to.equal(trace0);
        expect(create.spanContext().traceId).to.equal(trace0);
        expect(session.attributes).to.include({
          'xenon.device.udid': 'pixel',
          'xenon.session.result': 'success',
        });
        const [source] = named('xenon.command /source');
        const [element] = named('xenon.command /element');
        expect(source.parentSpanContext?.spanId).to.equal(session.spanContext().spanId);
        expect(element.attributes['xenon.webdriver.error']).to.equal('no such element');
        // The Node is handed the create's context with automation.start, and each command's
        // with its tunnel request, so its own spans join the same trace.
        const startCmd = node.commands.find((c) => c.command_type === 'automation.start')!;
        expect(startCmd.params.trace).to.deep.equal({
          traceparent: `00-${trace0}-${create.spanContext().spanId}-01`,
        });
        const sent = (path: string) => node.tunnelRequests.find((r) => r.path === path)?.trace;
        expect(sent('/session')?.traceparent).to.equal(
          `00-${trace0}-${create.spanContext().spanId}-01`,
        );
        expect(sent(`/session/appium-1/source`)?.traceparent).to.equal(
          `00-${trace0}-${source.spanContext().spanId}-01`,
        );
        // The session's history keeps the trace it joined.
        const history = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
        expect(history.traceId).to.equal(trace0);
      } finally {
        trace.disable();
      }
    });

    it("answers the plugin's vision scripts itself, through the session's own tunnel (ADR-0041)", async () => {
      // A 20 by 20 white screen with "OK" read at its middle by a fake OCR.
      const screenshot = (
        await sharp({ create: { width: 20, height: 20, channels: 3, background: '#fff' } })
          .png()
          .toBuffer()
      ).toString('base64');
      const ocr = {
        read: async () => ({
          text: 'OK',
          words: [{ text: 'OK', x0: 6, y0: 8, x1: 14, y1: 12, confidence: 95 }],
        }),
      };
      await start({ vision: new VisionCommands({ ocr, ai: null, aiOff: NO_PROVIDER }) });
      node.appium = (req) =>
        req.path.endsWith('/screenshot')
          ? { status: 200, value: screenshot }
          : req.path.endsWith('/actions')
            ? { status: 200, value: null }
            : undefined;
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({ capabilities: { alwaysMatch: { platformName: 'Android' } } })
        .expect(200);
      const id = created.body.value.sessionId;
      const tapped = await wd()
        .post(`/wd/hub/session/${id}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xe:smartTap', args: [{ text: 'ok' }] })
        .expect(200);
      expect(tapped.body.value).to.deep.include({
        clicked: true,
        message: 'Clicked OCR match for "ok"',
      });
      // The tap went to Appium as W3C actions, as the Hub's own request: no failure screenshot.
      const actions = node.tunnelRequests.find(
        (r) => r.method === 'POST' && r.path.endsWith('/actions'),
      )!;
      expect(JSON.parse(actions.body!).actions[0].actions[0]).to.include({ x: 10, y: 10 });
      expect(actions.evidence).to.equal(false);
      // An icon needs AI, which this Hub does not send screenshots to: refused, never guessed.
      const icon = await wd()
        .post(`/wd/hub/session/${id}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xe:smartTap', args: [{ icon: 'back arrow' }] })
        .expect(500);
      expect(icon.body.value).to.include({ error: 'unsupported operation', message: NO_PROVIDER });
      // The plugin's own route runs the same handler, with its body.
      await wd()
        .post(`/wd/hub/session/${id}/xenon/smart-tap`)
        .set('Authorization', BASIC)
        .send({ text: 'OK' })
        .expect(200);
      const sessionId = (await db.session.findFirst({ where: { deviceUdid: 'pixel' } })).id;
      await timeline.flush();
      const items = (await timeline.list('org_default', sessionId))!.items;
      expect(items.filter((c) => c.name === 'xe:smartTap').map((c) => c.status)).to.deep.equal([
        200, 500,
      ]);
      // Nothing of it reached Appium as an execute script.
      expect(node.tunnelRequests.some((r) => r.path.endsWith('/execute/sync'))).to.equal(false);
      await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);
    });

    it("names the session's Android app to the Node, so it is stopped when the session ends", async () => {
      await start();
      const caps = (pkg: string) => ({
        capabilities: { alwaysMatch: { platformName: 'Android', 'appium:appPackage': pkg } },
      });
      const first = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(caps('com.android.settings'))
        .expect(200);
      expect(commandsOf('automation.start')[0].params.app_package).to.equal('com.android.settings');
      await wd()
        .delete(`/wd/hub/session/${first.body.value.sessionId}`)
        .set('Authorization', BASIC)
        .expect(200);
      // Anything but a plain package name never reaches the device's shell.
      for (let i = 0; i < 50 && (await stateOf('pixel')) !== DeviceState.AVAILABLE; i++)
        await sleep(50);
      const second = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(caps('com.x;reboot'))
        .expect(200);
      expect(commandsOf('automation.start')[1].params).to.not.have.property('app_package');
      await wd()
        .delete(`/wd/hub/session/${second.body.value.sessionId}`)
        .set('Authorization', BASIC)
        .expect(200);
    });

    it("follows the device log of a WebDriver session, by the session's Xenon id", async () => {
      await start({}, [
        'lease.grant',
        'lease.end',
        'automation.start',
        'automation.stop',
        'device.logs.open',
        'device.logs.close',
      ]);
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      const appiumId = created.body.value.sessionId;
      const request = await db.sessionRequest.findFirst();
      const logs = new DeviceLogService({
        db,
        sessions: new LeasedSessionService({
          leases: new LeaseService(db),
          queue: new SessionQueue(db),
          gateway,
        }),
        leases: new LeaseService(db),
        gateway,
        resolver: new PrincipalResolver({ bootstrapKey: API_KEY, devMode: false }),
        openTimeoutMs: 1_500,
        recheckMs: 200,
      });
      logs.attach(server);
      try {
        // The key the WebDriver client used, so the view's re-checks keep resolving.
        const key = { kind: 'key', key: API_KEY, source: 'header' } as const;
        const view = await logs.open(BOOTSTRAP_PRINCIPAL, request.id, { minLevel: 'E' }, key);
        const events: any[] = [];
        view.start({ send: (e) => (events.push(e), true), close: () => undefined });
        const [channel] = [...node.logChannels.values()];
        // Under the lease the WebDriver session holds.
        const [grant] = commandsOf('lease.grant');
        expect(commandsOf('device.logs.open')[0].fencing_token).to.equal(grant.fencing_token);
        channel.batch([{ level: 'E', tag: 'AndroidRuntime', message: 'FATAL EXCEPTION: main' }]);
        for (let i = 0; i < 100 && !events.some((e) => e.type === 'records'); i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(events.find((e) => e.type === 'records').records[0]).to.include({
          tag: 'AndroidRuntime',
        });
        // Quitting the WebDriver session ends the view with its lease.
        await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC).expect(200);
        for (let i = 0; i < 100 && !events.some((e) => e.type === 'ended'); i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(events.at(-1)).to.deep.equal({
          type: 'ended',
          reason: 'the session no longer holds the device',
        });
      } finally {
        await logs.close();
      }
    });

    it('records every command on the session timeline, without bodies, with correlation ids', async () => {
      await start();
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .set('X-Request-Id', 'runner-42')
        .send(ANDROID)
        .expect(200);
      const appiumId = created.body.value.sessionId;
      const sessionId = created.headers['x-xenon-session-id'];
      expect(sessionId).to.be.a('string');
      expect(created.headers['x-xenon-command-id']).to.be.a('string');
      // The Node is told which session to collect evidence for, and what to collect.
      const [startCmd] = commandsOf('automation.start');
      expect(startCmd.params).to.deep.include({
        session_id: sessionId,
        evidence: {
          failure_screenshots: true,
          device_logs: true,
          debug_log: false,
          crashes: true,
        },
      });

      await wd().get(`/wd/hub/session/${appiumId}/source`).set('Authorization', BASIC).expect(200);
      const failed = await wd()
        .post(`/wd/hub/session/${appiumId}/element`)
        .set('Authorization', BASIC)
        .send({ using: 'accessibility id', value: 'Log in' })
        .expect(404);
      const failedId = failed.headers['x-xenon-command-id'];
      await wd()
        .post(`/wd/hub/session/${appiumId}/element/el-1/value`)
        .set('Authorization', BASIC)
        .send({ text: 'hunter2' })
        .expect(404);
      // Steps and statuses are the Hub's: Appium never sees them.
      const step = await wd()
        .post(`/wd/hub/session/${appiumId}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xenon: step', args: [{ name: 'Open the login screen' }] })
        .expect(200);
      expect(step.body.value.commandId).to.equal(step.headers['x-xenon-command-id']);
      await wd()
        .post(`/wd/hub/session/${appiumId}/execute/sync`)
        .set('Authorization', BASIC)
        .send({
          script: 'xenon: status',
          args: [{ status: 'failed', reason: 'login button missing' }],
        })
        .expect(200);
      await wd()
        .post(`/wd/hub/session/${appiumId}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xenon: status', args: [{ status: 'maybe' }] })
        .expect(400);
      await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC).expect(200);
      expect(node.tunnelRequests.map((r) => r.path)).to.not.include(
        `/session/${appiumId}/execute/sync`,
      );

      // The Node files a failure screenshot under failure:<tunnel>:<request> (evidence.rs); the
      // timeline joins on exactly that, and on nothing else.
      const shot = async (requestId: number, status = 'AVAILABLE') => {
        const id = `shot-${requestId}-${status}`;
        await db.artifact.create({
          data: {
            id,
            organizationId: 'org_default',
            kind: 'screenshot',
            status,
            objectKey: `orgs/org_default/artifacts/${id}`,
            contentType: 'image/png',
            sizeBytes: 10n,
            sha256: '0'.repeat(64),
            sessionId,
            nodeRequestId: failureScreenshotRequestId(String(startCmd.params.tunnel_id), requestId),
            createdByType: 'node',
            createdById: 'n',
          },
        });
        return id;
      };
      const stored = await shot(2);
      await shot(3, 'PENDING');

      const page = await timeline.list('org_default', sessionId);
      const items = page!.items;
      expect(items.map((c) => [c.seq, c.kind, c.name, c.status])).to.deep.equal([
        [0, 'command', 'new session', 200],
        [1, 'command', 'page source', 200],
        [2, 'command', 'find element', 404],
        [3, 'command', 'send keys', 404],
        [4, 'step', 'Open the login screen', null],
        [5, 'status', 'failed', null],
        [6, 'command', 'end session', 200],
      ]);
      expect(items[0].correlation).to.include({
        appiumSessionId: appiumId,
        clientRequestId: 'runner-42',
      });
      expect(items[2]).to.include({
        id: failedId,
        detail: 'accessibility id Log in',
        error: 'no such element',
        message: 'simulated: not found',
        path: '/element',
      });
      // Its tunnel request is the one the Node names a failure screenshot after.
      expect(items[2].correlation.tunnelId).to.equal(startCmd.params.tunnel_id);
      expect(items[2].correlation.tunnelRequestId).to.equal(2);
      expect(items[2].screenshotArtifactId).to.equal(stored);
      // An upload that never completed is not shown.
      expect(items[3].screenshotArtifactId).to.equal(null);
      expect(failureScreenshotRequestId('tn', 2)).to.equal('failure:tn:2');
      // What was typed is never kept, not even through an error message.
      expect(items[3]).to.include({ error: 'unknown command', message: null, detail: null });
      expect(JSON.stringify(items)).to.not.contain('hunter2');
      // The test's own verdict decides the session's result.
      const history = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
      expect(history.status).to.equal('failed');
      expect(page!.next).to.equal(null);
      const second = await timeline.list('org_default', sessionId, { after: 4, limit: 1 });
      expect(second!.items.map((c) => c.seq)).to.deep.equal([5]);
      expect(second!.next).to.equal(5);
      expect(await timeline.list('org_other', sessionId)).to.equal(null);
    });

    it('runs a suite written for the Xenon plugin: its capabilities and session commands', async () => {
      await start();
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({
          capabilities: {
            alwaysMatch: {
              platformName: 'Android',
              'xe:build': 'nightly-42',
              'xe:saveDeviceLogs': false,
              'xe:options': { accessKey: 'plugin-access', token: 'plugin-secret', name: 'Login' },
            },
            firstMatch: [{}],
          },
        })
        .expect(200);
      const appiumId = created.body.value.sessionId;
      const sessionId = created.headers['x-xenon-session-id'];
      const [startCmd] = commandsOf('automation.start');
      expect(startCmd.params.evidence).to.deep.equal({
        failure_screenshots: true,
        device_logs: false,
        debug_log: false,
        crashes: false,
      });
      // The plugin's credentials reach neither the queue, the record nor the Node.
      const request = await db.sessionRequest.findFirst();
      const row = () => db.session.findFirst({ where: { id: sessionId } });
      for (const stored of [request.capabilities, (await row()).desiredCapabilities, startCmd]) {
        const text = JSON.stringify(stored);
        expect(text).to.not.contain('plugin-secret');
        expect(text).to.not.contain('plugin-access');
      }
      expect(await row()).to.include({ name: 'Login' });
      expect((await db.build.findFirst()).name).to.equal('nightly-42');

      const run = async (script: string, args: unknown[]) =>
        (
          await wd()
            .post(`/wd/hub/session/${appiumId}/execute/sync`)
            .set('Authorization', BASIC)
            .send({ script, args })
            .expect(200)
        ).body.value;
      expect(await run('xenon: setSessionName', ['Checkout: pay by card'])).to.deep.equal({
        recorded: true,
      });
      expect(await run('xenon: addTag', ['smoke'])).to.deep.equal({ recorded: true });
      expect(await run('xenon: addTag', [{ tag: 'smoke' }])).to.deep.equal({ recorded: true });
      expect(await run('xe: addTag', ['payments'])).to.deep.equal({ recorded: true });
      expect(await run('xenon: debug', ['Reached the payment screen'])).to.deep.equal({
        recorded: true,
      });
      expect(
        await run('xenon: debug', [{ message: 'Card form open\u0000', level: 'Warning' }]),
      ).to.deep.equal({ recorded: true });
      // An unknown level is refused, never guessed, and the test carries on.
      expect(await run('xenon: debug', [{ message: 'x', level: 'fatal' }])).to.include({
        recorded: false,
      });
      // A command that saves nothing says why, and never fails the test.
      expect(await run('xenon: setSessionName', [])).to.include({ recorded: false });
      expect(await run('xenon: setSessionStatus', [{ status: 'maybe' }])).to.include({
        recorded: false,
      });
      // FakeNode stores no screenshot, so the evidence is not recorded either.
      const evidence = await run('xenon: captureEvidence', [{ reason: 'Paid', label: 'receipt' }]);
      expect(evidence.recorded).to.equal(false);
      expect(evidence.message).to.be.a('string');
      expect(
        await run('xenon: setSessionStatus', [
          { status: 'Failed', reason: 'Payment was declined' },
        ]),
      ).to.deep.equal({ recorded: true });
      await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC).expect(200);
      expect(node.tunnelRequests.map((r) => r.path)).to.not.include(
        `/session/${appiumId}/execute/sync`,
      );

      const ended = await row();
      expect(ended).to.include({
        name: 'Checkout: pay by card',
        status: 'failed',
        failureReason: 'Payment was declined',
      });
      expect(JSON.parse(ended.tags)).to.deep.equal(['smoke', 'payments']);
      const listed = await new SessionHistory(db).list('org_default');
      expect(listed.sessions[0].tags).to.deep.equal(['smoke', 'payments']);
      const items = (await timeline.list('org_default', sessionId))!.items;
      const notes = items.filter((c) => c.kind === 'note');
      expect(notes.map((c) => [c.detail, c.message])).to.deep.equal([
        [null, 'Reached the payment screen'],
        ['warn', 'Card form open'],
      ]);
      expect(items.map((c) => [c.kind, c.name, c.detail ?? c.message])).to.deep.include.members([
        ['status', 'failed', 'Payment was declined'],
      ]);
      expect(items.find((c) => c.kind === 'step')).to.include({ name: 'Paid', detail: 'receipt' });
      // Another organisation cannot name or tag the session.
      const history = new SessionHistory(db);
      expect(await history.rename('org_other', sessionId, 'x')).to.be.a('string');
      expect(await history.addTag('org_other', sessionId, 'x')).to.be.a('string');
    });

    it('files a screenshot on each command that changes the screen with xenon:screenshotOnEveryCommand, and on no other', async () => {
      await start();
      const send = gateway.sendCommand.bind(gateway);
      const supports = gateway.supports.bind(gateway);
      let shots = 0;
      // An Appium that finds the element and does what it is told.
      node.appium = (req) =>
        req.path.endsWith('/element')
          ? { status: 200, value: { 'element-6066-11e4-a52e-4f735466cecf': 'el-1' } }
          : /\/element\/el-1\/(click|value)$/.test(req.path)
            ? { status: 200, value: null }
            : undefined;
      (gateway as any).supports = (nodeId: string, command: string) =>
        command === 'device.screenshot' || supports(nodeId, command as any);
      // A Node uploads the screenshot before it answers: the timeline links stored ones only.
      const stored = async () => {
        const id = `step-${++shots}`;
        await db.artifact.create({
          data: {
            id,
            organizationId: 'org_default',
            kind: 'screenshot',
            status: 'AVAILABLE',
            objectKey: `orgs/org_default/artifacts/${id}`,
            contentType: 'image/png',
            sizeBytes: 1n,
            sha256: '0'.repeat(64),
            createdByType: 'node',
            createdById: 'node',
          },
        });
        return { artifact_id: id };
      };
      (gateway as any).sendCommand = (nodeId: string, command: any) =>
        command.commandType === 'device.screenshot' ? stored() : send(nodeId, command);
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({
          capabilities: {
            alwaysMatch: {
              ...ANDROID.capabilities.alwaysMatch,
              'xenon:screenshotOnEveryCommand': true,
            },
          },
        })
        .expect(200);
      const appiumId = created.body.value.sessionId;
      const sessionId = created.headers['x-xenon-session-id'];
      const post = (path: string, body: object) =>
        wd().post(`/wd/hub/session/${appiumId}${path}`).set('Authorization', BASIC).send(body);
      await post('/element', { using: 'id', value: 'pay' }).expect(200);
      await post('/element/el-1/click', {}).expect(200);
      await post('/element/el-1/value', { text: 'x' }).expect(200);
      // The screenshots go on their own tasks, after the replies.
      await new Promise((r) => setTimeout(r, 100));
      await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC).expect(200);
      const items = (await timeline.list('org_default', sessionId))!.items;
      const by = (name: string) => items.find((c) => c.name === name);
      expect(by('find element')!.screenshotArtifactId).to.equal(null);
      expect(by('click')!.screenshotArtifactId).to.equal('step-1');
      expect(by('send keys')!.screenshotArtifactId).to.equal('step-2');
      expect(shots).to.equal(2);
    });

    describe('xenon:actionEffect', () => {
      const androidScreen = (inner: string) =>
        `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">` +
        `<android.widget.FrameLayout resource-id="root" bounds="[0,0][1000,2000]">${inner}` +
        `</android.widget.FrameLayout></hierarchy>`;
      const A = androidScreen(
        '<android.widget.Button resource-id="go" text="Go" enabled="true" bounds="[100,100][300,200]"/>' +
          '<android.widget.EditText resource-id="name" text="" bounds="[100,300][900,400]"/>',
      );
      const B = androidScreen(
        '<android.widget.Button resource-id="go" text="Done" enabled="true" bounds="[100,100][300,200]"/>',
      );
      const C = androidScreen(
        '<android.widget.TextView resource-id="end" text="Thanks" bounds="[100,100][300,200]"/>',
      );
      const SENTINEL = 'zq-typed-sentinel-71';
      const CLICK_ANSWER = { clicked: 'by-the-device' };

      /** The fake device: what its screen shows, and what each scripted command does to it. */
      let screen: string;
      let sourceFails: boolean;
      let fieldText: string;
      let onClick: (() => void) | null;

      const caps = (extra: Record<string, unknown> = {}) => ({
        capabilities: {
          alwaysMatch: {
            platformName: 'Android',
            'xenon:actionEffect': { enabled: true, settleMs: 200 },
            ...extra,
          },
        },
      });

      function scriptDevice() {
        screen = A;
        sourceFails = false;
        fieldText = '';
        onClick = null;
        node.appium = (req) => {
          const sub = req.path.replace(/^\/session\/[^/]+/, '');
          if (req.method === 'GET' && sub === '/source') {
            return sourceFails
              ? { status: 500, value: { error: 'unknown error', message: 'dump failed' } }
              : { status: 200, value: screen };
          }
          if (req.method === 'GET' && sub === '/element/el-1/rect') {
            return { status: 200, value: { x: 100, y: 100, width: 200, height: 100 } };
          }
          if (req.method === 'GET' && sub === '/element/el-2/rect') {
            return { status: 200, value: { x: 100, y: 300, width: 800, height: 100 } };
          }
          if (req.method === 'GET' && sub === '/element/el-2/attribute/text') {
            return { status: 200, value: fieldText };
          }
          if (req.method === 'POST' && sub === '/element/el-1/click') {
            onClick?.();
            return { status: 200, value: CLICK_ANSWER };
          }
          if (req.method === 'POST' && sub === '/element/el-2/value') {
            fieldText = JSON.parse(req.body ?? '{}').text ?? '';
            return { status: 200, value: null };
          }
          if (req.method === 'POST' && (sub === '/context' || sub === '/url')) {
            if (sub === '/url') screen = C;
            return { status: 200, value: null };
          }
          return undefined;
        };
      }

      async function open(body: object = caps()) {
        const created = await wd()
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .send(body)
          .expect(200);
        const appiumId = created.body.value.sessionId as string;
        return {
          appiumId,
          sessionId: created.headers['x-xenon-session-id'] as string,
          post: (path: string, payload: object = {}) =>
            wd()
              .post(`/wd/hub/session/${appiumId}${path}`)
              .set('Authorization', BASIC)
              .send(payload),
          quit: () =>
            wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC).expect(200),
        };
      }

      const commandItems = async (sessionId: string, of: CommandTimeline = timeline) => {
        await of.flush();
        return (await of.list('org_default', sessionId))!.items.filter(
          (i) => i.kind === 'command' && i.name !== 'new session',
        );
      };
      const hubReads = () =>
        node.tunnelRequests.filter(
          (r) => r.method === 'GET' && /\/(source|rect|attribute\/text)$/.test(r.path),
        );

      it('answers changed on the entry and the header when a click changes the screen', async () => {
        await start();
        scriptDevice();
        onClick = () => (screen = B);
        const s = await open();
        const reply = await s.post('/element/el-1/click').expect(200);
        expect(reply.headers['x-xenon-effect']).to.equal('changed');
        expect(reply.headers).to.not.have.property('x-xenon-typed');
        // The reply is the device's own.
        expect(reply.body).to.deep.equal({ value: CLICK_ANSWER });
        await s.quit();
        const [click] = await commandItems(s.sessionId);
        expect(click.name).to.equal('click');
        expect(click.effect).to.include({ result: 'changed', reason: null, typed: null });
      });

      it('answers no_effect for a screen that stays the same, and keeps the check out of the duration', async () => {
        await start();
        scriptDevice();
        const s = await open();
        const began = Date.now();
        const reply = await s.post('/element/el-1/click').expect(200);
        const wall = Date.now() - began;
        expect(reply.headers['x-xenon-effect']).to.equal('no_effect');
        await s.quit();
        const [click] = await commandItems(s.sessionId);
        expect(click.effect!.result).to.equal('no_effect');
        // At least the settle time was spent checking, and not counted as the command's own.
        expect(click.effect!.ms).to.be.at.least(150);
        expect(click.durationMs + click.effect!.ms).to.be.at.most(wall + 5);
        expect(click.durationMs).to.be.below(wall - click.effect!.ms + 5);
      });

      it('suspends checking while a timed-out read is still running on the device, and resumes once it answers', async function () {
        // The read timeout is a constant (5 s), so the held read must outlast it for real.
        this.timeout(30_000);
        await start();
        scriptDevice();
        const plain = node.appium!;
        let held = 0;
        node.appium = (req) => {
          const sub = req.path.replace(/^\/session\/[^/]+/, '');
          // Only the first page-source read is slow: held past our 5 s timeout, then answered.
          if (req.method === 'GET' && sub === '/source' && held++ === 0) {
            return { status: 200, value: screen, delayMs: 6500 };
          }
          return plain(req);
        };
        const s = await open();
        const first = await s.post('/element/el-1/click').expect(200);
        expect(first.headers['x-xenon-effect']).to.equal('unknown');
        const readsAfterFirst = hubReads().length;
        // The device is still busy with the held read: no read is queued behind it.
        const second = await s.post('/element/el-1/click').expect(200);
        expect(second.headers['x-xenon-effect']).to.equal('unknown');
        expect(hubReads().length).to.equal(readsAfterFirst);
        // Once the late answer is in, the next click is checked again.
        await new Promise((r) => setTimeout(r, 4500));
        onClick = () => (screen = B);
        const third = await s.post('/element/el-1/click').expect(200);
        expect(third.headers['x-xenon-effect']).to.equal('changed');
        await s.quit();
        const items = await commandItems(s.sessionId);
        const clicks = items.filter((i) => i.name === 'click');
        expect(clicks.map((c) => [c.effect!.result, c.effect!.reason])).to.deep.equal([
          ['unknown', 'timeout'],
          ['unknown', 'timeout'],
          ['changed', null],
        ]);
      });

      it('checks typed text without the text reaching the timeline, the headers or a log line', async () => {
        // Every log line goes through the console (packages/core logger).
        const lines: string[] = [];
        const levels = ['log', 'info', 'warn', 'error'] as const;
        const saved = levels.map((l) => console[l]);
        for (const l of levels)
          console[l] = (...args: unknown[]) => void lines.push(args.join(' '));
        try {
          await start();
          scriptDevice();
          const s = await open();
          const reply = await s
            .post('/element/el-2/value', { text: SENTINEL, value: [...SENTINEL] })
            .expect(200);
          expect(reply.headers['x-xenon-typed']).to.equal('matched');
          expect(JSON.stringify(reply.headers)).to.not.contain(SENTINEL);
          await s.quit();
          const [typed] = await commandItems(s.sessionId);
          expect(typed.effect!.typed).to.equal('matched');
          const rows = await db.sessionCommand.findMany({ where: { sessionId: s.sessionId } });
          expect(
            JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
          ).to.not.contain(SENTINEL);
          expect(lines.join('\n')).to.not.contain(SENTINEL);
        } finally {
          levels.forEach((l, i) => (console[l] = saved[i]));
        }
      });

      it('sends no read and stores no effect for a session that did not ask', async () => {
        await start();
        scriptDevice();
        onClick = () => (screen = B);
        const s = await open(ANDROID);
        const reply = await s.post('/element/el-1/click').expect(200);
        expect(reply.headers).to.not.have.property('x-xenon-effect');
        await s.post('/element/el-2/value', { text: 'abc' }).expect(200);
        await s.quit();
        expect(hubReads()).to.deep.equal([]);
        const items = await commandItems(s.sessionId);
        expect(items).to.have.length(3);
        for (const item of items) expect(item.effect).to.equal(null);
      });

      it('makes its reads with evidence off and leaves them off the timeline', async () => {
        await start();
        scriptDevice();
        onClick = () => (screen = B);
        const s = await open();
        await s.post('/element/el-1/click').expect(200);
        await s.post('/element/el-2/value', { text: 'abc' }).expect(200);
        await s.quit();
        const reads = hubReads();
        expect(reads.length).to.be.at.least(4);
        for (const r of reads) expect(r.evidence, r.path).to.equal(false);
        const click = node.tunnelRequests.find((r) => r.path.endsWith('/element/el-1/click'))!;
        expect(click.evidence).to.equal(undefined);
        // Two client commands and a quit: the Hub's reads are not entries.
        expect(await commandItems(s.sessionId)).to.have.length(3);
      });

      it("answers the device's status and body even when the screen cannot be read", async () => {
        await start();
        scriptDevice();
        sourceFails = true;
        const s = await open();
        const reply = await s.post('/element/el-1/click').expect(200);
        expect(reply.body).to.deep.equal({ value: CLICK_ANSWER });
        expect(reply.headers['x-xenon-effect']).to.equal('unknown');
        await s.quit();
        const [click] = await commandItems(s.sessionId);
        expect(click.effect).to.include({ result: 'unknown', reason: 'read_failed' });
      });

      it('rewrites an earlier no_effect to unknown/late when the next check finds the screen changed', async () => {
        await start();
        scriptDevice();
        const s = await open();
        const first = await s.post('/element/el-1/click').expect(200);
        expect(first.headers['x-xenon-effect']).to.equal('no_effect');
        // The screen changes after the settle time, with no action in between.
        screen = B;
        await s.post('/element/el-1/click').expect(200);
        await s.quit();
        const [click1, click2] = await commandItems(s.sessionId);
        expect(click1.effect).to.include({ result: 'unknown', reason: 'late' });
        expect(click2.effect!.result).to.equal('no_effect');
      });

      it('leaves an earlier no_effect alone when an unchecked command changed the screen in between', async () => {
        await start();
        scriptDevice();
        const s = await open();
        await s.post('/element/el-1/click').expect(200);
        // Navigation is not checked, but may change the screen: the next change proves nothing.
        await s.post('/url', { url: 'https://shop.example/done' }).expect(200);
        await s.post('/element/el-1/click').expect(200);
        await s.quit();
        const [click1] = await commandItems(s.sessionId);
        expect(click1.effect!.result).to.equal('no_effect');
      });

      it("leaves an earlier no_effect alone when the Hub's own vision tap ran in between", async () => {
        const white = (
          await sharp({ create: { width: 20, height: 20, channels: 3, background: '#fff' } })
            .png()
            .toBuffer()
        ).toString('base64');
        const ocr = {
          read: async () => ({
            text: 'OK',
            words: [{ text: 'OK', x0: 6, y0: 8, x1: 14, y1: 12, confidence: 95 }],
          }),
        };
        await start({ vision: new VisionCommands({ ocr, ai: null, aiOff: NO_PROVIDER }) });
        scriptDevice();
        const device = node.appium!;
        node.appium = (req) => {
          if (req.path.endsWith('/screenshot')) return { status: 200, value: white };
          // The vision tap reaches the device as W3C actions and changes the screen.
          if (req.method === 'POST' && req.path.endsWith('/actions')) {
            screen = C;
            return { status: 200, value: null };
          }
          return device(req);
        };
        const s = await open();
        await s.post('/element/el-1/click').expect(200);
        await s
          .post('/execute/sync', { script: 'xe:smartTap', args: [{ text: 'ok' }] })
          .expect(200);
        await s.post('/element/el-1/click').expect(200);
        await s.quit();
        const [click1] = await commandItems(s.sessionId);
        expect(click1.name).to.equal('click');
        expect(click1.effect!.result).to.equal('no_effect');
      });

      it('still answers the effect in the headers once the timeline is full, and arms nothing for the unrecorded command', async () => {
        // The create takes the first entry, the first click the second; nothing more is kept.
        const capped = new CommandTimeline(db, { maxPerSession: 2 });
        await start({ timeline: capped });
        scriptDevice();
        const s = await open();
        const first = await s.post('/element/el-1/click').expect(200);
        expect(first.headers).to.have.property('x-xenon-command-id');
        screen = B;
        const second = await s.post('/element/el-1/click').expect(200);
        expect(second.headers).to.not.have.property('x-xenon-command-id');
        expect(second.headers['x-xenon-effect']).to.equal('no_effect');
        // The second click has no row, so the change before the third corrects nothing.
        screen = C;
        const third = await s.post('/element/el-1/click').expect(200);
        expect(third.headers['x-xenon-effect']).to.equal('no_effect');
        await s.quit();
        const items = await commandItems(s.sessionId, capped);
        expect(items).to.have.length(1);
        // The first click's row exists, so the second click's before-read still corrects it.
        expect(items[0].effect).to.include({ result: 'unknown', reason: 'late' });
      });

      it('answers unknown/webview after a switch to a webview, with self-healing off', async () => {
        await start();
        scriptDevice();
        const s = await open(caps({ 'xenon:selfHealing': false }));
        await s.post('/context', { name: 'WEBVIEW_com.shop' }).expect(200);
        const before = hubReads().length;
        const reply = await s.post('/element/el-1/click').expect(200);
        expect(reply.headers['x-xenon-effect']).to.equal('unknown');
        expect(hubReads()).to.have.length(before);
        await s.post('/context', { name: 'NATIVE_APP' }).expect(200);
        const native = await s.post('/element/el-1/click').expect(200);
        expect(native.headers['x-xenon-effect']).to.equal('no_effect');
        await s.quit();
        const [, click] = await commandItems(s.sessionId);
        expect(click.effect).to.include({ result: 'unknown', reason: 'webview' });
      });

      it('answers unknown/webview from the start for a session that starts in a browser', async () => {
        await start();
        scriptDevice();
        const s = await open(caps({ browserName: 'Chrome' }));
        const reply = await s.post('/element/el-1/click').expect(200);
        expect(reply.headers['x-xenon-effect']).to.equal('unknown');
        await s.quit();
        expect(hubReads()).to.deep.equal([]);
        const [click] = await commandItems(s.sessionId);
        expect(click.effect).to.include({ result: 'unknown', reason: 'webview' });
      });

      it('answers unknown/unsupported for a driver it cannot read, and reads nothing', async () => {
        await start();
        scriptDevice();
        const s = await open(caps({ 'appium:automationName': 'Espresso' }));
        const reply = await s.post('/element/el-1/click').expect(200);
        expect(reply.headers['x-xenon-effect']).to.equal('unknown');
        await s.quit();
        expect(hubReads()).to.deep.equal([]);
        const [click] = await commandItems(s.sessionId);
        expect(click.effect).to.include({ result: 'unknown', reason: 'unsupported' });
      });

      it('goes by the driver Appium answered, not only the one asked for', async () => {
        await start();
        scriptDevice();
        const device = node.appium!;
        // Appium lifted an automationName from appium:options over the default the Hub filled in.
        node.appium = (req) =>
          req.method === 'POST' && req.path === '/session'
            ? {
                status: 200,
                value: {
                  sessionId: 'appium-espresso',
                  capabilities: { platformName: 'Android', automationName: 'Espresso' },
                },
              }
            : device(req);
        const s = await open(caps({ 'appium:options': { automationName: 'Espresso' } }));
        const reply = await s.post('/element/el-1/click').expect(200);
        expect(reply.headers['x-xenon-effect']).to.equal('unknown');
        await s.quit();
        expect(hubReads()).to.deep.equal([]);
        const [click] = await commandItems(s.sessionId);
        expect(click.effect).to.include({ result: 'unknown', reason: 'unsupported' });
      });

      it('refuses a value of the wrong type before leasing a device', async () => {
        await start();
        for (const value of ['true', 1, { settleMs: 'x' }]) {
          const refused = await wd()
            .post('/wd/hub/session')
            .set('Authorization', BASIC)
            .send({
              capabilities: {
                alwaysMatch: { platformName: 'Android', 'xenon:actionEffect': value },
              },
            })
            .expect(400);
          expect(refused.body.value.error).to.equal('invalid argument');
          expect(refused.body.value.message).to.contain('xenon:actionEffect');
        }
        expect(commandsOf('lease.grant')).to.have.length(0);
        expect(commandsOf('automation.start')).to.have.length(0);
      });

      it('keeps the capability from Appium and from the Node', async () => {
        await start();
        scriptDevice();
        const s = await open();
        await s.quit();
        const create = node.tunnelRequests.find(
          (r) => r.method === 'POST' && r.path === '/session',
        )!;
        const sent = JSON.parse(create.body!).capabilities.alwaysMatch;
        expect(sent).to.not.have.property('xenon:actionEffect');
        expect(sent['appium:automationName']).to.equal('UiAutomator2');
        const [startCmd] = commandsOf('automation.start');
        expect(JSON.stringify(startCmd.params)).to.not.contain('actionEffect');
      });

      it('puts the result on the command span, and joins its reads to that span', async () => {
        const exporter = new InMemorySpanExporter();
        const provider = new BasicTracerProvider({
          spanProcessors: [new SimpleSpanProcessor(exporter)],
        });
        trace.setGlobalTracerProvider(provider);
        try {
          await start();
          scriptDevice();
          onClick = () => (screen = B);
          const s = await open();
          await s.post('/element/el-1/click').expect(200);
          await s.quit();
          const [click] = exporter
            .getFinishedSpans()
            .filter((sp) => sp.name.startsWith('xenon.command') && sp.name.endsWith('/click'));
          expect(click.attributes['xenon.command.effect']).to.equal('changed');
          const reads = hubReads();
          expect(reads.length).to.be.at.least(2);
          for (const r of reads) {
            expect(r.trace?.traceparent).to.contain(click.spanContext().spanId);
          }
        } finally {
          trace.disable();
        }
      });
    });

    it('keeps the screenshot of xenon: captureEvidence on the timeline', async () => {
      await start();
      // The Node stores the screenshot as an artifact and answers with its id (XEN-113).
      const send = gateway.sendCommand.bind(gateway);
      const supports = gateway.supports.bind(gateway);
      (gateway as any).supports = (nodeId: string, command: string) =>
        command === 'device.screenshot' || supports(nodeId, command as any);
      (gateway as any).sendCommand = (nodeId: string, command: any) =>
        command.commandType === 'device.screenshot'
          ? Promise.resolve({ artifact_id: 'evidence-1' })
          : send(nodeId, command);
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      const appiumId = created.body.value.sessionId;
      const sessionId = created.headers['x-xenon-session-id'];
      await db.artifact.create({
        data: {
          id: 'evidence-1',
          organizationId: 'org_default',
          kind: 'screenshot',
          status: 'AVAILABLE',
          objectKey: 'orgs/org_default/artifacts/evidence-1',
          contentType: 'image/png',
          sizeBytes: 10n,
          sha256: '0'.repeat(64),
          sessionId,
          createdByType: 'node',
          createdById: 'n',
        },
      });
      const answer = await wd()
        .post(`/wd/hub/session/${appiumId}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xenon: captureEvidence', args: ['Payment confirmed'] })
        .expect(200);
      expect(answer.body.value).to.deep.equal({ recorded: true });
      await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC).expect(200);
      const items = (await timeline.list('org_default', sessionId))!.items;
      expect(items.find((c) => c.kind === 'step')).to.include({
        name: 'Payment confirmed',
        screenshotArtifactId: 'evidence-1',
      });
    });

    it('refuses a plugin capability the Hub cannot honour, leasing nothing', async () => {
      await start();
      const refused = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({
          capabilities: {
            alwaysMatch: { platformName: 'Android', 'xe:options': { leaseId: '' } },
            firstMatch: [{}],
          },
        })
        .expect(400);
      expect(refused.body.value.error).to.equal('invalid argument');
      expect(refused.body.value.message).to.contain('leaseId');
      expect(await db.sessionRequest.count()).to.equal(0);
      expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
    });

    it('records a session whose start failed, and why a session ended', async () => {
      await start();
      node.appiumBehaviour = 'refuse-session';
      const refused = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(500);
      const page = await timeline.list('org_default', refused.headers['x-xenon-session-id']);
      expect(page!.items.map((c) => [c.name, c.status, c.error])).to.deep.equal([
        ['new session', 500, 'session not created'],
      ]);

      node.appiumBehaviour = 'ok';
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      for (const socket of node.tunnels.values()) socket.close();
      const sessionId = created.headers['x-xenon-session-id'];
      for (let i = 0; i < 100; i++) {
        const items = (await timeline.list('org_default', sessionId))!.items;
        if (items.length === 2) break;
        await sleep(20);
      }
      const items = (await timeline.list('org_default', sessionId))!.items;
      expect(items.map((c) => [c.kind, c.name, c.detail])).to.deep.equal([
        ['command', 'new session', 'pixel'],
        ['status', 'session ended', 'device connection lost'],
      ]);
    });

    it("answers another organisation's session as unknown", async () => {
      await start();
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      const sessionId = created.body.value.sessionId;
      const outsider = {
        ...BOOTSTRAP_PRINCIPAL,
        orgId: 'org_other',
        actor: { type: 'user' as const, id: 'eve' },
      };
      const reply = await automation.command(outsider, 'DELETE', sessionId, '');
      expect(reply.status).to.equal(404);
      expect(JSON.parse(reply.body).value.error).to.equal('invalid session id');
      // Untouched: the session still runs for its own organisation.
      expect(await stateOf('pixel')).to.equal(DeviceState.LEASED);
      expect(node.tunnelRequests.map((r) => `${r.method} ${r.path}`)).to.deep.equal([
        'POST /session',
      ]);
      await wd().get(`/wd/hub/session/${sessionId}/source`).set('Authorization', BASIC).expect(200);
      const request = await db.sessionRequest.findFirst();
      expect(request).to.include({ organizationId: 'org_default', createdByType: 'bootstrap' });
    });

    /**
     * appium-mcp's WebDriver library sends the URL's credential with `POST /session` only, and
     * follows `appium:directConnect*` for everything after. So these send none after the create.
     */
    describe('a session created with a WebDriver token (ADR-0030)', () => {
      async function createAsAgent() {
        const { token } = tokens.mintWebDriver(
          BOOTSTRAP_PRINCIPAL,
          { kind: 'key', keyId: 'key1' },
          60_000,
        );
        const basic = `Basic ${Buffer.from(`xenon-session:${token}`).toString('base64')}`;
        const created = await wd()
          .post('/wd/hub/session')
          .set('Authorization', basic)
          .send(ANDROID)
          .expect(200);
        const { sessionId, capabilities } = created.body.value;
        return {
          sessionId: sessionId as string,
          capabilities,
          path: capabilities['appium:directConnectPath'] as string,
          basic,
        };
      }

      it('takes later commands without a credential at the address the create answered', async () => {
        await start();
        const { sessionId, capabilities, path } = await createAsAgent();
        const { port } = server.address() as AddressInfo;
        expect(capabilities).to.include({
          'appium:directConnectProtocol': 'http',
          'appium:directConnectHost': '127.0.0.1',
          'appium:directConnectPort': port,
        });
        expect(path).to.match(/^\/wd\/hub\/direct\/xwc1\.[\w-]{43}$/);
        expect(capabilities).to.include({ platformName: 'Android' });

        const source = await wd().get(`${path}/session/${sessionId}/source`).expect(200);
        expect(source.body.value).to.contain('Settings');
        await wd().delete(`${path}/session/${sessionId}`).expect(200);
        expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
        // Appium sees the same paths as always.
        expect(node.tunnelRequests.map((r) => r.path)).to.include(`/session/${sessionId}/source`);

        // The address dies with the session.
        const after = await wd().get(`${path}/session/${sessionId}/source`).expect(404);
        expect(after.body.value.error).to.equal('invalid session id');
        // It is never kept with the session's history.
        const history = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
        expect(history.sessionCapabilities).to.not.contain('xwc1.');
        expect(history.sessionCapabilities).to.not.contain('directConnect');
      });

      it('opens only that session, and nothing else', async () => {
        await start();
        const { sessionId, path } = await createAsAgent();
        await wd().get(`${path}/session/appium-99/source`).expect(404);
        await wd().post(`${path}/session`).send(ANDROID).expect(404);
        await wd().get(`${path}/status`).expect(404);
        await wd()
          .get(`/wd/hub/direct/xwc1.${'a'.repeat(43)}/session/${sessionId}/source`)
          .expect(404);
        // Without the address a command still needs a credential.
        await wd().get(`/wd/hub/session/${sessionId}/source`).expect(401);
        // A credential sent to the address is still judged: a wrong one is not ignored.
        await wd()
          .get(`${path}/session/${sessionId}/source`)
          .set('X-Xenon-API-Key', 'wrong')
          .expect(401);
      });

      it('refuses the address once what minted the token is revoked', async () => {
        await start();
        const { sessionId, path } = await createAsAgent();
        keyLives = false;
        await wd().get(`${path}/session/${sessionId}/source`).expect(401);
        expect(node.tunnelRequests.map((r) => r.path)).to.not.include(
          `/session/${sessionId}/source`,
        );
      });

      it('lets a caller with its own credential reach everything at the address', async () => {
        await start();
        const { path, basic } = await createAsAgent();
        await wd().get(`${path}/status`).set('Authorization', basic).expect(200);
        await wd().get(`${path}/status`).expect(404);
      });

      it("builds the address on the Hub's public URL when it has one", async () => {
        publicUrl = 'https://lab.example/xenon/';
        await start();
        const { capabilities } = await createAsAgent();
        expect(capabilities).to.include({
          'appium:directConnectProtocol': 'https',
          'appium:directConnectHost': 'lab.example',
          'appium:directConnectPort': 443,
        });
      });

      it('never stores the secret a test quotes back in what it says', async () => {
        await start();
        const { sessionId, path } = await createAsAgent();
        const quoted = `no such element at ${path}/session/${sessionId}/element`;
        const script = (name: string, arg: object) =>
          wd()
            .post(`${path}/session/${sessionId}/execute/sync`)
            .send({ script: name, args: [arg] })
            .expect(200);
        await script('xenon: step', { name: quoted });
        await script('xenon: status', { status: 'failed', reason: quoted });
        await wd().delete(`${path}/session/${sessionId}`).expect(200);
        await timeline.flush();
        const history = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
        expect(history.failureReason).to.contain('no such element').and.not.contain('xwc1.');
        const commands = await db.sessionCommand.findMany();
        expect(JSON.stringify(commands)).to.contain('[secret]').and.not.contain('xwc1.');
      });

      it('never stores the secret in the reason a session is ended with', async () => {
        await start();
        const { path } = await createAsAgent();
        const row = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
        await leasedSessions.end(row.id, row.organizationId, `lost ${path}`, 'failed');
        const history = await db.session.findFirst({ where: { id: row.id } });
        expect(history.failureReason).to.contain('lost').and.not.contain('xwc1.');
        const leases = await db.deviceLease.findMany();
        const released = JSON.stringify(leases.map((l: any) => l.releaseReason));
        expect(released).to.contain('[secret]').and.not.contain('xwc1.');
      });

      it('is answered to no other caller', async () => {
        await start();
        const created = await wd()
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .send(ANDROID)
          .expect(200);
        expect(JSON.stringify(created.body)).to.not.contain('directConnect');
      });
    });

    it('requires the API key, as a header or as basic auth', async () => {
      await start();
      const refused = await wd().post('/wd/hub/session').send(ANDROID).expect(401);
      expect(refused.body.value.error).to.equal('invalid argument');
      await wd().get('/wd/hub/status').set('X-Xenon-API-Key', API_KEY).expect(200);
      await wd().get('/wd/hub/status').set('Authorization', BASIC).expect(200);
      await wd()
        .get('/wd/hub/status')
        .set('Authorization', `Basic ${Buffer.from('xenon:wrong').toString('base64')}`)
        .expect(401);
    });

    it('fails session creation cleanly when no device frees up in time', async () => {
      await start();
      const ios = {
        capabilities: { alwaysMatch: { platformName: 'iOS', 'xenon:queueTimeoutMs': 300 } },
      };
      const reply = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ios)
        .expect(500);
      expect(reply.body.value.error).to.equal('session not created');
      expect(reply.body.value.message).to.match(/no matching device/);
      expect(await db.sessionRequest.count({ where: { state: 'QUEUED' } })).to.equal(0);
    });

    it('refuses a malformed device selector as an invalid argument, queueing nothing', async () => {
      await start();
      const reply = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({ capabilities: { alwaysMatch: { platformName: 'Android', 'xenon:tags': 'lab' } } })
        .expect(400);
      expect(reply.body.value.error).to.equal('invalid argument');
      expect(reply.body.value.message).to.match(/xenon:tags/);
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    it('releases the device when Appium cannot start or refuses the session', async () => {
      await start();
      node.appiumBehaviour = 'fail-start';
      const failed = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(500);
      expect(failed.body.value.message).to.match(/appium not installed/);
      expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);

      node.appiumBehaviour = 'refuse-session';
      const refused = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(500);
      expect(refused.body.value.message).to.match(/no such driver/);
      expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
      expect(node.tunnels.size).to.equal(0);
      expect(await db.session.count({ where: { status: 'failed' } })).to.equal(2);
    });

    it('ends the session when the device connection drops', async () => {
      await start();
      const created = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send(ANDROID)
        .expect(200);
      const sessionId = created.body.value.sessionId;
      [...node.tunnels.values()][0].close();
      for (let i = 0; i < 50 && automation.activeSessions().length > 0; i++) await sleep(20);
      const gone = await wd()
        .get(`/wd/hub/session/${sessionId}/source`)
        .set('Authorization', BASIC)
        .expect(404);
      expect(gone.body.value.error).to.equal('invalid session id');
      for (let i = 0; i < 50 && (await stateOf('pixel')) !== DeviceState.AVAILABLE; i++)
        await sleep(20);
      expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
    });

    it('ends a session whose client went quiet past its lease', async () => {
      await start({ leaseTtlMs: 300, sweepIntervalMs: 100 });
      await wd().post('/wd/hub/session').set('Authorization', BASIC).send(ANDROID).expect(200);
      // The sweep ends the session, then tells the Node and closes the tunnel: wait for all three.
      const settled = () =>
        automation.activeSessions().length === 0 &&
        commandsOf('automation.stop').length > 0 &&
        node.tunnels.size === 0;
      for (let i = 0; i < 150 && !settled(); i++) await sleep(20);
      expect(automation.activeSessions()).to.deep.equal([]);
      expect(commandsOf('automation.stop')).to.have.length(1);
      expect(node.tunnels.size).to.equal(0);
    });

    it('merges W3C capabilities and pins them to the device', () => {
      const merged = mergeCapabilities({
        capabilities: {
          alwaysMatch: { platformName: 'iOS' },
          firstMatch: [{ 'appium:app': '/x.ipa' }, {}],
        },
      });
      expect(merged).to.deep.equal({ platformName: 'iOS', 'appium:app': '/x.ipa' });
      const device = { id: 'd', udid: 'u1', nodeId: 'n', platform: 'ios', sdk: '27' };
      expect(capabilitiesForDevice({ ...merged, 'appium:udid': 'other' }, device)).to.include({
        'appium:udid': 'u1',
        'appium:automationName': 'XCUITest',
      });
      expect(
        capabilitiesForDevice(
          { 'appium:automationName': 'Espresso' },
          { ...device, platform: 'android' },
        ),
      ).to.include({ 'appium:automationName': 'Espresso' });
    });

    it('never lets a client choose the WebDriverAgent the Node started', () => {
      const device = { id: 'd', udid: 'u1', nodeId: 'n', platform: 'ios', sdk: '27' };
      const caps = capabilitiesForDevice(
        {
          'appium:webDriverAgentUrl': 'http://127.0.0.1:51000',
          webDriverAgentUrl: 'http://127.0.0.1:51002',
          'appium:wdaLaunchTimeout': 60000,
        },
        device,
      );
      expect(caps).to.not.have.any.keys('appium:webDriverAgentUrl', 'webDriverAgentUrl');
      expect(caps).to.include({ 'appium:wdaLaunchTimeout': 60000, 'appium:udid': 'u1' });
    });
  },
);
