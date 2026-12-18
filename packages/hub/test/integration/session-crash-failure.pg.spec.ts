/**
 * A failed session filed under its app's crash or ANR (docs/adr/0058, docs/adr/0036), through
 * /wd/hub, a fake Node and the crashes it sends: the earliest crash of the session's app decides,
 * another app's never does, the Hub's own end reasons still win, a passed session is never filed,
 * a crash arriving after the failure was filed re-files it, and the bug report carries them.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { Writable } from 'stream';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { SessionCrashService } from '../../src/session/SessionCrashService';
import { FailureAnalysis } from '../../src/failures/FailureAnalysis';
import { BugReportService, parseBugReportQuery } from '../../src/failures/BugReportService';
import { TestCaseService } from '../../src/testcases/TestCaseService';
import { FakeNode } from '../support/FakeNode';
import { unzip } from '../support/unzip';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'crash-failure-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const APP = 'com.example.app';
const NOT_LOCATED =
  'An element could not be located on the page using the given search parameters.';

async function collect(write: (out: Writable) => Promise<void>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _enc, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  await write(sink);
  return Buffer.concat(chunks);
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Sessions filed under their app crash or ANR (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let cleanup: DeviceCleanupService | undefined;
    let automation: AutomationService;
    let crashes: SessionCrashService;
    let failures: FailureAnalysis;
    let timeline: CommandTimeline;
    let node: FakeNode;
    /** Likely causes worked out, one per call. */
    let diagnosed: string[] = [];
    let now = Date.now();

    async function start() {
      const app = express();
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      crashes = new SessionCrashService({ db });
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500, crashes });
      gateway.attach(server);
      // Every ended lease is cleaned before the device is free again (ADR-0013), as in the Hub.
      cleanup = new DeviceCleanupService({ db, gateway });
      cleanup.start(100);
      timeline = new CommandTimeline(db);
      // Tests started and ended inside a session (`xenon: startTest` / `endTest`).
      const testCases = new TestCaseService({ db });
      const history = new SessionHistory(db, { testCases });
      failures = new FailureAnalysis({
        db,
        flushTimeline: () => timeline.flush(),
        fileByCrashes: true,
        diagnoser: {
          async diagnose(sessionId: string) {
            diagnosed.push(sessionId);
            await db.session.update({
              where: { id: sessionId },
              data: { aiAnalysis: `likely cause ${diagnosed.length}` },
            });
          },
        },
      });
      history.onFailed = (id) => failures.submit(id);
      crashes.onRecorded((id, row) => failures.refile(id, row));
      const sessions = new LeasedSessionService({
        leases: new LeaseService(db),
        cleanup,
        queue: new SessionQueue(db),
        gateway,
        history,
      });
      // As the Hub does: a cleaned device serves whoever waits for one.
      cleanup.on('cleaned', () => void sessions.dispatch().catch(() => undefined));
      automation = new AutomationService({
        db,
        gateway,
        sessions,
        timeline,
        history,
        testCases,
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
      await node.connect({ name: 'mac-1', enrollmentToken: 'enroll', supportedCommands: COMMANDS });
      const stored = once(gateway, 'inventory');
      node.inventory([{ udid: 'pixel', capabilities: ['automation.start'] }] as any);
      await stored;
    }

    const wd = () => request(server);
    const startParams = () =>
      node.commands.filter((c) => c.command_type === 'automation.start').at(-1)!.params;
    /** An open session: its WebDriver id and its Xenon id. */
    async function open(caps: Record<string, unknown> = { 'appium:appPackage': APP }) {
      const res = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({
          capabilities: {
            alwaysMatch: { platformName: 'Android', 'xenon:queueTimeoutMs': 1_500, ...caps },
            firstMatch: [{}],
          },
        })
        .expect(200);
      return {
        webdriverId: res.body.value.sessionId as string,
        sessionId: startParams().session_id as string,
      };
    }
    /** Ends the session as the test says it failed: a missing element. */
    async function fail(webdriverId: string) {
      await wd()
        .post(`/wd/hub/session/${webdriverId}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xenon: status', args: [{ status: 'failed', reason: NOT_LOCATED }] })
        .expect(200);
      await wd().delete(`/wd/hub/session/${webdriverId}`).set('Authorization', BASIC).expect(200);
      await failures.idle();
    }
    async function crash(sessionId: string, extra: Record<string, unknown> = {}) {
      const ok = await crashes.record(node.nodeId!, {
        type: 'session.crash',
        session_id: sessionId,
        kind: 'crash',
        process: APP,
        pid: 4242,
        at: now,
        summary: 'java.lang.IllegalStateException: boom',
        source: 'logcat',
        ...extra,
      } as any);
      expect(ok, 'crash stored').to.equal(true);
    }
    const stored = (id: string) =>
      db.session.findUnique({
        where: { id },
        select: { status: true, failureCategory: true, aiAnalysis: true },
      });

    before(() => {
      testDb = createTestDb('session_crash_failure_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      now = Date.now();
      diagnosed = [];
      for (const table of [
        'testCaseSession',
        'testCase',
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
      await start();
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

    it("files a failed session under its app's crash", async () => {
      const s = await open();
      await crash(s.sessionId);
      await fail(s.webdriverId);
      expect(await stored(s.sessionId)).to.deep.include({
        status: 'failed',
        failureCategory: 'APP_CRASH',
      });
    });

    it("files a failed session under its app's ANR as App not responding", async () => {
      const s = await open();
      await crash(s.sessionId, { kind: 'anr', summary: 'ANR in com.example.app' });
      await fail(s.webdriverId);
      expect((await stored(s.sessionId)).failureCategory).to.equal('APP_NOT_RESPONDING');
    });

    it("lets the earliest of the app's crashes decide, skipping another app's", async () => {
      const s = await open();
      // Arriving out of order: the ANR first, then an earlier crash; another app's is earlier still.
      await crash(s.sessionId, { kind: 'anr', at: now + 2_000 });
      await crash(s.sessionId, { kind: 'crash', at: now + 1_000 });
      await crash(s.sessionId, { kind: 'anr', at: now, process: 'com.android.systemui' });
      await fail(s.webdriverId);
      expect((await stored(s.sessionId)).failureCategory).to.equal('APP_CRASH');
    });

    it("counts no crash when the session names no app, and never another app's", async () => {
      const none = await open({});
      await crash(none.sessionId, { process: 'com.google.android.gms', kind: 'anr' });
      await fail(none.webdriverId);
      const recorded = await db.sessionCrash.findMany({ where: { sessionId: none.sessionId } });
      expect(recorded.map((r: any) => r.app)).to.deep.equal([null]);
      expect((await stored(none.sessionId)).failureCategory).to.equal('ELEMENT_NOT_FOUND');

      const other = await open();
      await crash(other.sessionId, { process: 'com.other.app' });
      await fail(other.webdriverId);
      const rows = await db.sessionCrash.findMany({ where: { sessionId: other.sessionId } });
      expect(rows.map((r: any) => r.app)).to.deep.equal([false]);
      expect((await stored(other.sessionId)).failureCategory).to.equal('ELEMENT_NOT_FOUND');
      // Nor does one arriving later.
      await crash(other.sessionId, { process: 'com.other.app', at: now + 5_000 });
      expect((await stored(other.sessionId)).failureCategory).to.equal('ELEMENT_NOT_FOUND');
    });

    it("keeps the category of the Hub's own end reason, before and after a crash", async () => {
      const s = await open();
      await crash(s.sessionId);
      // The Node's tunnel drops, as when its machine goes away.
      for (const socket of node.tunnels.values()) socket.close();
      for (let i = 0; i < 50 && (await stored(s.sessionId)).status === 'running'; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await failures.idle();
      expect((await stored(s.sessionId)).failureCategory).to.equal('SESSION_LOST');
      await crash(s.sessionId, { at: now + 1_000 });
      expect((await stored(s.sessionId)).failureCategory).to.equal('SESSION_LOST');
    });

    it('files a session a failed test ended under its app crash, also one arriving later', async () => {
      const failByTest = async (webdriverId: string) => {
        const run = (script: string, arg: string) =>
          wd()
            .post(`/wd/hub/session/${webdriverId}/execute/sync`)
            .set('Authorization', BASIC)
            .send({ script, args: [arg] })
            .expect(200);
        await run('xenon: startTest', 'Checkout#pays');
        await run('xenon: endTest', 'failed');
        await wd().delete(`/wd/hub/session/${webdriverId}`).set('Authorization', BASIC).expect(200);
        await failures.idle();
      };
      const before = await open();
      await crash(before.sessionId);
      await failByTest(before.webdriverId);
      const row = await db.session.findUnique({ where: { id: before.sessionId } });
      expect(row).to.include({ failureReason: 'test_failed', failureCategory: 'APP_CRASH' });

      const later = await open();
      await failByTest(later.webdriverId);
      expect((await stored(later.sessionId)).failureCategory).to.equal('UNKNOWN');
      await crash(later.sessionId, { at: now + 1_000, kind: 'anr' });
      expect((await stored(later.sessionId)).failureCategory).to.equal('APP_NOT_RESPONDING');
    });

    it('never files a passed session, whatever crashed', async () => {
      const s = await open();
      await crash(s.sessionId);
      await wd().delete(`/wd/hub/session/${s.webdriverId}`).set('Authorization', BASIC).expect(200);
      await failures.idle();
      await crash(s.sessionId, { at: now + 1_000, kind: 'anr' });
      await failures.idle();
      expect(await stored(s.sessionId)).to.deep.include({ failureCategory: null });
      expect((await stored(s.sessionId)).status).to.not.equal('failed');
    });

    it('re-files a filed failure when its app crash arrives later, and asks no new cause', async () => {
      const s = await open();
      await fail(s.webdriverId);
      expect(await stored(s.sessionId)).to.deep.equal({
        status: 'failed',
        failureCategory: 'ELEMENT_NOT_FOUND',
        aiAnalysis: 'likely cause 1',
      });
      // An iPhone's crash report arrives a few seconds after the session ended.
      await crash(s.sessionId, {
        source: 'ios_crash_report',
        artifact: 'ExampleApp-2026-12-02-101500.ips',
        kind: 'anr',
      });
      expect(await stored(s.sessionId)).to.deep.equal({
        status: 'failed',
        failureCategory: 'APP_NOT_RESPONDING',
        aiAnalysis: 'likely cause 1',
      });
      // An earlier crash arriving after that one decides instead.
      await crash(s.sessionId, { at: now - 1_000 });
      expect((await stored(s.sessionId)).failureCategory).to.equal('APP_CRASH');
      await failures.idle();
      expect(diagnosed).to.deep.equal([s.sessionId]);
    });

    it('waits for a crash still being stored before filing, so a stale read never wins', async () => {
      const s = await open();
      await crash(s.sessionId, { at: now + 1_000 });
      await fail(s.webdriverId);
      expect((await stored(s.sessionId)).failureCategory).to.equal('APP_CRASH');
      // An earlier ANR is being stored (its lock held, its row not committed) while the analysis
      // runs again: the analysis must read it once committed, not file from what it saw before.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const holding = new Promise<void>((r) => (locked = r));
      const inserting = db.$transaction(
        async (tx: any) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`session_crashes:${s.sessionId}`}))`;
          await tx.sessionCrash.create({
            data: {
              organizationId: 'org_default',
              sessionId: s.sessionId,
              kind: 'anr',
              process: APP,
              app: true,
              at: new Date(now),
              summary: 'ANR in com.example.app',
              source: 'logcat',
            },
          });
          locked();
          await gate;
        },
        { timeout: 10_000 },
      );
      await holding;
      const analysing = failures.analyse(s.sessionId);
      await new Promise((r) => setTimeout(r, 300));
      release();
      await inserting;
      // No refile here: the listener may have run before the analysis wrote; the analysis alone
      // must end on the earliest crash.
      await analysing;
      expect((await stored(s.sessionId)).failureCategory).to.equal('APP_NOT_RESPONDING');
    });

    it("puts the session's crashes, oldest first, in both kinds of bug report", async () => {
      const s = await open();
      await crash(s.sessionId, { at: now + 1_000, kind: 'anr', summary: 'ANR in com.example.app' });
      await crash(s.sessionId, { at: now });
      await fail(s.webdriverId);
      const reports = new BugReportService({ db, timeline, failures, crashes, hubVersion: 'test' });
      const expected = { crashes: await crashes.list('org_default', s.sessionId) };
      expect(expected.crashes.map((c) => c.kind)).to.deep.equal(['crash', 'anr']);
      for (const mode of ['full', 'slice']) {
        const report = await reports.prepare({
          orgId: 'org_default',
          sessionId: s.sessionId,
          ...parseBugReportQuery({ mode }),
          hidden: [],
        });
        const zip = unzip(await collect((out) => report.write(out)));
        expect(JSON.parse(zip.get('crashes.json')!.toString()), mode).to.deep.equal(expected);
        const manifest = JSON.parse(zip.get('manifest.json')!.toString());
        expect(manifest.artifacts.crashes, mode).to.equal(2);
        expect(manifest.failure.category).to.equal('APP_CRASH');
        expect(zip.get('README.md')!.toString()).to.contain('crashes.json: 2');
      }
      // A session without crashes has no crashes.json.
      const quiet = await open();
      await fail(quiet.webdriverId);
      const report = await reports.prepare({
        orgId: 'org_default',
        sessionId: quiet.sessionId,
        ...parseBugReportQuery({ mode: 'full' }),
        hidden: [],
      });
      const zip = unzip(await collect((out) => report.write(out)));
      expect(zip.has('crashes.json')).to.equal(false);
      expect(JSON.parse(zip.get('manifest.json')!.toString()).artifacts.crashes).to.equal(0);
      // Crashes that cannot be read are left out with a warning, and the report is still built.
      const broken = new BugReportService({
        db,
        timeline,
        failures,
        crashes: { list: async () => Promise.reject(new Error('db gone')) },
        hubVersion: 'test',
      });
      const partial = await broken.prepare({
        orgId: 'org_default',
        sessionId: s.sessionId,
        ...parseBugReportQuery({ mode: 'full' }),
        hidden: [],
      });
      const partialZip = unzip(await collect((out) => partial.write(out)));
      expect(partialZip.has('crashes.json')).to.equal(false);
      const warned = JSON.parse(partialZip.get('manifest.json')!.toString()).warnings;
      expect(warned).to.include('crashes.json left out: the crashes could not be read');
    });
  },
);
