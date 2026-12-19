/**
 * Why a v1 session failed and its bug report (docs/adr/0036), through /wd/hub and a fake Node: the
 * category filed after a failed end, the Hub's own reasons, and what a report carries for whom.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import { readFileSync } from 'fs';
import path from 'path';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { Readable, Writable } from 'stream';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { RESTRICTED_KINDS } from '../../src/artifacts/ArtifactService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { FailureAnalysis } from '../../src/failures/FailureAnalysis';
import { BugReportService, parseBugReportQuery } from '../../src/failures/BugReportService';
import { parseIndex, planCut, type CutPlan, type Mp4Index } from '../../src/recordings/mp4Cut';
import { FakeNode } from '../support/FakeNode';
import { unzip } from '../support/unzip';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'failures-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const NOT_LOCATED =
  'An element could not be located on the page using the given search parameters.';

/** A recording the Node's own writer made (crates/xenon-node/src/mp4.rs): 7.3 s, 4 GOPs. */
const RECORDING = readFileSync(path.join(__dirname, '../fixtures/recording/xenon-gops.mp4'));

/** A cut that must exist. */
function planOf(index: Mp4Index, from: number, to: number): CutPlan {
  const plan = planCut(index, from, to);
  if (!plan || 'refused' in plan) throw new Error(`no cut: ${JSON.stringify(plan)}`);
  return plan;
}

interface FakeFile {
  id: string;
  kind: string;
  name: string;
  bytes: Buffer;
  createdAt?: string;
  mediaStartedAt?: string | null;
}

/**
 * Stands in for ArtifactService: two files of a session, one of them a network capture, plus any
 * recording parts. Listed newest first, as the real one does; every read is recorded.
 */
function fakeArtifacts(sessionId: () => string, videos: FakeFile[] = []) {
  const files: FakeFile[] = [
    { id: 'shot-1', kind: 'screenshot', name: 'failure.png', bytes: Buffer.from('PNGDATA') },
    {
      id: 'har-1',
      kind: 'network_capture',
      name: 'network.har',
      bytes: Buffer.from('{"log":{}}'),
    },
    ...videos,
  ];
  const readable = (id: string, hidden: readonly string[]) => {
    const f = files.find((x) => x.id === id);
    return f && !hidden.includes(f.kind) ? f : null;
  };
  return {
    storageConfigured: true,
    opened: [] as string[],
    ranges: [] as Array<[string, number, number]>,
    async list(_org: string, filter: { sessionId?: string }) {
      if (filter.sessionId !== sessionId()) return [];
      return files
        .map((f) => ({
          id: f.id,
          kind: f.kind,
          name: f.name,
          sizeBytes: f.bytes.length,
          sha256: `sha-${f.id}`,
          createdAt: f.createdAt ?? new Date().toISOString(),
          mediaStartedAt: f.mediaStartedAt ?? null,
        }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async open(_org: string, id: string, hidden: readonly string[]) {
      const f = readable(id, hidden);
      if (!f) return null;
      this.opened.push(id);
      return Readable.from([f.bytes]);
    },
    async readRange(_o: string, id: string, hidden: readonly string[], at: number, n: number) {
      const f = readable(id, hidden);
      if (!f) return null;
      this.ranges.push([id, at, n]);
      if (at + n > f.bytes.length) throw new RangeError('outside the object');
      return f.bytes.subarray(at, at + n);
    },
    async openRange(_o: string, id: string, hidden: readonly string[], at: number, n: number) {
      const f = readable(id, hidden);
      if (!f) return null;
      this.ranges.push([id, at, n]);
      // In small chunks, as a store would send them.
      const bytes = f.bytes.subarray(at, at + n);
      const chunks = [];
      for (let i = 0; i < bytes.length; i += 1000) chunks.push(bytes.subarray(i, i + 1000));
      return Readable.from(chunks);
    },
  };
}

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
  'Session failures and bug reports (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let cleanup: DeviceCleanupService | undefined;
    let automation: AutomationService;
    let failures: FailureAnalysis;
    let node: FakeNode;
    let timeline: CommandTimeline;
    const audited: any[] = [];

    async function start() {
      const app = express();
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
      gateway.attach(server);
      // Every ended lease is cleaned before the device is free again (ADR-0013), as in the Hub.
      cleanup = new DeviceCleanupService({ db, gateway });
      cleanup.start(100);
      timeline = new CommandTimeline(db);
      const history = new SessionHistory(db);
      failures = new FailureAnalysis({ db, flushTimeline: () => timeline.flush() });
      history.onFailed = (id) => failures.submit(id);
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
    const open = async () => {
      const res = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({
          capabilities: {
            alwaysMatch: { platformName: 'Android', 'xenon:queueTimeoutMs': 1_500 },
            firstMatch: [{}],
          },
        })
        .expect(200);
      return res.body.value.sessionId as string;
    };
    const xenonId = async () =>
      (await db.session.findFirst({ orderBy: { startTime: 'desc' }, select: { id: true } })).id;
    const stored = async (id: string) =>
      db.session.findUnique({ where: { id }, select: { status: true, failureCategory: true } });

    before(() => {
      testDb = createTestDb('session_failures_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      audited.length = 0;
      for (const table of [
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

    it("files a test's failed find as Element not found, from the command's own error", async () => {
      node.appium = (req) =>
        req.path.endsWith('/element')
          ? { status: 404, value: { error: 'no such element', message: NOT_LOCATED } }
          : undefined;
      const id = await open();
      await wd()
        .post(`/wd/hub/session/${id}/element`)
        .set('Authorization', BASIC)
        .send({ using: 'id', value: 'com.acme:id/pay' })
        .expect(404);
      await wd()
        .post(`/wd/hub/session/${id}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xenon: status', args: [{ status: 'failed', reason: NOT_LOCATED }] })
        .expect(200);
      const sid = await xenonId();
      await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);
      await failures.idle();
      expect(await stored(sid)).to.deep.equal({
        status: 'failed',
        failureCategory: 'ELEMENT_NOT_FOUND',
      });
      const view = await failures.read('org_default', sid);
      expect(view).to.deep.include({
        category: 'ELEMENT_NOT_FOUND',
        diagnosis: 'off',
        analysis: null,
      });
      expect(await failures.read('org_other', sid)).to.equal(null);
    });

    it('files a Node lost mid-session as Session lost, and a passed session not at all', async () => {
      const passed = await open();
      const passedId = await xenonId();
      await wd().delete(`/wd/hub/session/${passed}`).set('Authorization', BASIC).expect(200);
      await open();
      const lostId = await xenonId();
      // The Node's tunnel drops, as when its machine goes away.
      for (const socket of node.tunnels.values()) socket.close();
      for (let i = 0; i < 50 && (await stored(lostId)).status === 'running'; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await failures.idle();
      expect(await stored(lostId)).to.deep.equal({
        status: 'failed',
        failureCategory: 'SESSION_LOST',
      });
      expect((await stored(passedId)).failureCategory).to.equal(null);
    });

    it("builds a report from the run, and leaves a viewer's without the network capture", async () => {
      node.appium = (req) =>
        req.path.endsWith('/element')
          ? { status: 404, value: { error: 'no such element', message: NOT_LOCATED } }
          : undefined;
      const id = await open();
      const sid = await xenonId();
      await wd()
        .post(`/wd/hub/session/${id}/element`)
        .set('Authorization', BASIC)
        .send({ using: 'id', value: 'com.acme:id/pay' })
        .expect(404);
      await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);
      await timeline.flush();
      const artifacts = fakeArtifacts(() => sid);
      const reports = new BugReportService({
        db,
        artifacts: artifacts as any,
        timeline,
        failures,
        audit: { record: async (e: any) => void audited.push(e) },
        hubVersion: 'test',
      });

      const asViewer = await reports.prepare({
        orgId: 'org_default',
        sessionId: sid,
        ...parseBugReportQuery({ mode: 'full' }),
        hidden: RESTRICTED_KINDS,
      });
      const viewerZip = unzip(await collect((out) => asViewer.write(out)));
      expect([...viewerZip.keys()]).to.include.members([
        'manifest.json',
        'README.md',
        'commands.json',
        'commands.txt',
        'screenshots/01-failure.png',
      ]);
      expect([...viewerZip.keys()].some((k) => k.startsWith('network/'))).to.equal(false);
      expect(artifacts.opened).to.deep.equal(['shot-1']);
      const manifest = JSON.parse(viewerZip.get('manifest.json')!.toString());
      expect(manifest.warnings.join(' ')).to.contain('network_capture left out');
      expect(manifest.lastCommand).to.deep.include({
        name: 'find element',
        detail: 'id com.acme:id/pay',
        status: 404,
        error: 'no such element',
      });
      expect(manifest).to.not.have.property('capabilities');
      expect(viewerZip.get('screenshots/01-failure.png')!.toString()).to.equal('PNGDATA');

      const asEngineer = await reports.prepare({
        orgId: 'org_default',
        sessionId: sid,
        ...parseBugReportQuery({ mode: 'slice', windowSec: '30' }),
        hidden: [],
      });
      const engineerZip = unzip(await collect((out) => asEngineer.write(out)));
      expect(engineerZip.get('network/network.har')!.toString()).to.equal('{"log":{}}');
      expect(audited.map((e) => [e.action, e.detail.network])).to.deep.equal([
        ['session.bug_report', false],
        ['session.bug_report', true],
      ]);

      // Another organisation's session is unknown, and so is a bad query.
      let status = 0;
      await reports
        .prepare({ orgId: 'org_other', sessionId: sid, mode: 'full', windowSec: 60, hidden: [] })
        .catch((e) => (status = e.status));
      expect(status).to.equal(404);
      expect(() => parseBugReportQuery({ mode: 'slice', windowSec: '2' })).to.throw('windowSec');
      expect(() => parseBugReportQuery({})).to.throw('mode');
    });

    /** A finished session that ran for a minute, so a slice window falls inside its recording. */
    async function minuteLongSession(): Promise<{ sid: string; end: number }> {
      const id = await open();
      const sid = await xenonId();
      await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);
      const row = await db.session.findUnique({ where: { id: sid } });
      const end = row.endTime.getTime();
      await db.session.update({ where: { id: sid }, data: { startTime: new Date(end - 60_000) } });
      return { sid, end };
    }

    it("carries each command's action effect in commands.json, and null where none was checked", async () => {
      const { sid, end } = await minuteLongSession();
      const cursor = { ...timeline.cursor('org_default', sid), nextSeq: 900 };
      // Inside the session's window, which the report cuts the list to.
      const base = { kind: 'command' as const, startedAt: new Date(end - 5_000), durationMs: 5 };
      timeline.record(cursor, {
        ...base,
        name: 'click',
        effect: { result: 'no_effect', reason: null, typed: null, ms: 1020 },
      });
      timeline.record(cursor, {
        ...base,
        name: 'send keys',
        effect: { result: 'unknown', reason: 'blind', typed: 'mismatch', ms: 40 },
      });
      timeline.record(cursor, { ...base, name: 'page source' });
      await timeline.flush();
      const reports = new BugReportService({
        db,
        artifacts: fakeArtifacts(() => sid) as any,
        timeline,
        failures,
        audit: { record: async () => undefined },
        hubVersion: 'test',
      });
      const { zip } = await reportOf(reports, sid, { mode: 'full' });
      const commands = JSON.parse(zip.get('commands.json')!.toString());
      const byName = (n: string) => commands.find((c: any) => c.name === n);
      expect(byName('click').effect).to.deep.equal({
        result: 'no_effect',
        reason: null,
        typed: null,
        ms: 1020,
      });
      expect(byName('send keys').effect).to.deep.equal({
        result: 'unknown',
        reason: 'blind',
        typed: 'mismatch',
        ms: 40,
      });
      expect(byName('page source').effect).to.equal(null);
    });

    /** Three rotated parts uploaded out of clock order: B first, then C, then A. */
    const threeParts = (end: number, c: Buffer = RECORDING): FakeFile[] => [
      {
        id: 'part-a',
        kind: 'video',
        name: 'recording-1.mp4',
        bytes: RECORDING,
        createdAt: new Date(end - 1_000).toISOString(),
        mediaStartedAt: new Date(end - 50_000).toISOString(),
      },
      {
        id: 'part-b',
        kind: 'video',
        name: 'recording-2.mp4',
        bytes: RECORDING,
        createdAt: new Date(end - 3_000).toISOString(),
        mediaStartedAt: new Date(end - 12_000).toISOString(),
      },
      {
        id: 'part-c',
        kind: 'video',
        name: 'recording-3.mp4',
        bytes: c,
        createdAt: new Date(end - 2_000).toISOString(),
        mediaStartedAt: new Date(end - 6_000).toISOString(),
      },
    ];

    const reportOf = async (
      reports: BugReportService,
      sid: string,
      query: Record<string, unknown>,
    ) => {
      const prepared = await reports.prepare({
        orgId: 'org_default',
        sessionId: sid,
        ...parseBugReportQuery(query),
        hidden: [],
      });
      const zip = unzip(await collect((out) => prepared.write(out)));
      return { zip, manifest: JSON.parse(zip.get('manifest.json')!.toString()) };
    };

    it('carries every recording part in clock order, and a slice cut to the window', async () => {
      const { sid, end } = await minuteLongSession();
      const artifacts = fakeArtifacts(() => sid, threeParts(end));
      const reports = new BugReportService({
        db,
        artifacts: artifacts as any,
        timeline,
        audit: { record: async (e: any) => void audited.push(e) },
        hubVersion: 'test',
      });

      // Full: all three, whole, in the order they were recorded, not uploaded.
      const full = await reportOf(reports, sid, { mode: 'full' });
      expect(artifacts.opened.filter((id) => id.startsWith('part-'))).to.deep.equal([
        'part-a',
        'part-b',
        'part-c',
      ]);
      const fullParts = full.manifest.artifacts.recording.parts;
      expect(fullParts.map((p: any) => [p.artifactId, p.file, p.cut, p.included])).to.deep.equal([
        ['part-a', 'recording/part1.mp4', false, true],
        ['part-b', 'recording/part2.mp4', false, true],
        ['part-c', 'recording/part3.mp4', false, true],
      ]);
      expect(fullParts[1]).to.deep.include({
        sourceSha256: 'sha-part-b',
        partStartedAt: new Date(end - 12_000).toISOString(),
        approximate: false,
      });
      expect(full.zip.get('recording/part3.mp4')!.equals(RECORDING)).to.equal(true);
      expect(artifacts.ranges, 'full mode reads no index').to.deep.equal([]);

      // Slice, the last 10 s: 2 s into part B, which runs on into part C.
      artifacts.opened.length = 0;
      const slice = await reportOf(reports, sid, { mode: 'slice', windowSec: '10' });
      expect(artifacts.opened.filter((id) => id.startsWith('part-'))).to.deep.equal([]);
      const recording = slice.manifest.artifacts.recording;
      expect(recording).to.deep.include({
        artifactId: 'part-b',
        included: true,
        windowOffsetSec: 2,
        windowDurationSec: 10,
      });
      const index = (parseIndex(RECORDING, RECORDING.length) as any).index;
      const planB = planOf(index, 2 * 90_000, 10 * 90_000);
      const planC = planOf(index, -4 * 90_000, 6 * 90_000);
      const keyB = planB.startTicks / 90;
      expect(keyB).to.be.below(2_000);
      expect(recording.parts).to.deep.equal([
        {
          artifactId: 'part-b',
          sourceSha256: 'sha-part-b',
          file: 'recording/part2.mp4',
          partStartedAt: new Date(end - 12_000).toISOString(),
          approximate: false,
          cut: true,
          cutStartedAt: new Date(end - 12_000 + keyB).toISOString(),
          leadInSec: Math.round(2_000 - keyB) / 1000,
          durationSec: Math.round(planB.durationTicks / 90) / 1000,
          included: true,
        },
        {
          artifactId: 'part-c',
          sourceSha256: 'sha-part-c',
          file: 'recording/part3.mp4',
          partStartedAt: new Date(end - 6_000).toISOString(),
          approximate: false,
          cut: true,
          cutStartedAt: new Date(end - 6_000).toISOString(),
          leadInSec: 0,
          durationSec: Math.round(planC.durationTicks / 90) / 1000,
          included: true,
        },
      ]);
      const cutB = slice.zip.get('recording/part2.mp4')!;
      const media = (p: typeof planB) =>
        RECORDING.subarray(p.mediaOffset, p.mediaOffset + p.mediaLength);
      expect(cutB.equals(Buffer.concat([planB.header, media(planB)]))).to.equal(true);
      expect(cutB.length).to.be.below(RECORDING.length);
      expect('index' in parseIndex(cutB, cutB.length)).to.equal(true);
      expect(slice.zip.has('recording/part1.mp4')).to.equal(false);
      expect(slice.manifest.warnings.join(' ')).to.not.contain('not cut');
      // The samples were read as one range of each part, never the part whole.
      expect(artifacts.ranges).to.deep.include(['part-b', planB.mediaOffset, planB.mediaLength]);
      expect(artifacts.ranges.some(([id]) => id === 'part-a')).to.equal(false);
      expect(audited.map((e) => [e.action, e.detail.recordingCut])).to.deep.equal([
        ['session.bug_report', false],
        ['session.bug_report', true],
      ]);
    });

    it('names a part it cannot cut with a warning, and still builds the report', async () => {
      const { sid, end } = await minuteLongSession();
      const broken = Buffer.from(RECORDING);
      // 64-bit chunk offsets, which the Node never writes.
      broken.write('co64', broken.indexOf('stco'), 'latin1');
      const artifacts = fakeArtifacts(() => sid, threeParts(end, broken));
      const reports = new BugReportService({
        db,
        artifacts: artifacts as any,
        timeline,
        audit: { record: async (e: any) => void audited.push(e) },
        hubVersion: 'test',
      });
      const slice = await reportOf(reports, sid, { mode: 'slice', windowSec: '10' });
      const parts = slice.manifest.artifacts.recording.parts;
      expect(parts.map((p: any) => [p.artifactId, p.cut, p.included, p.file])).to.deep.equal([
        ['part-b', true, true, 'recording/part2.mp4'],
        ['part-c', false, false, null],
      ]);
      // Seek to the window in that part: it starts 6 s before the end, the window 10 s before.
      expect(slice.manifest.warnings.join(' ')).to.match(
        /recording\/part3\.mp4 is not cut to the window \(64-bit chunk offsets.*part-c whole and seek to 0 s/,
      );
      expect(slice.zip.has('recording/part3.mp4')).to.equal(false);
      expect(slice.zip.has('recording/part2.mp4')).to.equal(true);
      expect(audited.at(-1).detail.recordingCut).to.equal(true);
    });

    it('still cuts a part whose start is approximate, and says the cut may be off', async () => {
      const { sid, end } = await minuteLongSession();
      // An older Node: no first-frame time, so the part is placed at the session's start.
      const old: FakeFile = {
        id: 'part-old',
        kind: 'video',
        name: 'recording.mp4',
        bytes: RECORDING,
        mediaStartedAt: null,
      };
      const artifacts = fakeArtifacts(() => sid, [old]);
      const reports = new BugReportService({
        db,
        artifacts: artifacts as any,
        timeline,
        audit: { record: async (e: any) => void audited.push(e) },
        hubVersion: 'test',
      });
      // A window inside the 7.3 s the part holds from the session's start.
      await db.session.update({ where: { id: sid }, data: { endTime: new Date(end - 54_000) } });
      const inside = await reportOf(reports, sid, { mode: 'slice', windowSec: '5' });
      const [part] = inside.manifest.artifacts.recording.parts;
      expect(part).to.deep.include({ artifactId: 'part-old', approximate: true, cut: true });
      expect(part.file).to.equal('recording/part1.mp4');
      expect(inside.manifest.warnings.join(' ')).to.contain(
        'recording/part1.mp4: its start time is not known exactly',
      );

      // A window past where it would end: named, not dropped, since its start is a guess.
      await db.session.update({ where: { id: sid }, data: { endTime: new Date(end) } });
      const past = await reportOf(reports, sid, { mode: 'slice', windowSec: '10' });
      expect(
        past.manifest.artifacts.recording.parts.map((p: any) => [p.cut, p.file]),
      ).to.deep.equal([[false, null]]);
      expect(past.manifest.warnings.join(' ')).to.contain(
        'recording/part1.mp4 is not cut to the window (its start time is not known)',
      );
    });

    it('names every approximate part, even when later parts follow it', async () => {
      const { sid } = await minuteLongSession();
      // An older Node's three rotated parts: none says when it started, so all sit at the start.
      const old = [1, 2, 3].map(
        (i): FakeFile => ({
          id: `part-old-${i}`,
          kind: 'video',
          name: `recording-${i}.mp4`,
          bytes: RECORDING,
          createdAt: new Date(Date.now() - 10_000 + i).toISOString(),
          mediaStartedAt: null,
        }),
      );
      const reports = new BugReportService({
        db,
        artifacts: fakeArtifacts(() => sid, old) as any,
        timeline,
        hubVersion: 'test',
      });
      const slice = await reportOf(reports, sid, { mode: 'slice', windowSec: '10' });
      const parts = slice.manifest.artifacts.recording.parts;
      expect(parts.map((p: any) => [p.artifactId, p.approximate, p.cut])).to.deep.equal([
        ['part-old-1', true, false],
        ['part-old-2', true, false],
        ['part-old-3', true, false],
      ]);
      for (const n of [1, 2, 3]) {
        expect(slice.manifest.warnings.join(' ')).to.contain(
          `recording/part${n}.mp4 is not cut to the window (its start time is not known)`,
        );
      }
    });

    it('cuts the last 16 parts in a window and names the ones before them', async () => {
      const { sid, end } = await minuteLongSession();
      // 17 parts started inside the last 10 s, half a second apart.
      const many = Array.from(
        { length: 17 },
        (_, i): FakeFile => ({
          id: `part-${String(i + 1).padStart(2, '0')}`,
          kind: 'video',
          name: `recording-${i + 1}.mp4`,
          bytes: RECORDING,
          mediaStartedAt: new Date(end - 9_500 + i * 500).toISOString(),
        }),
      );
      const reports = new BugReportService({
        db,
        artifacts: fakeArtifacts(() => sid, many) as any,
        timeline,
        hubVersion: 'test',
      });
      const slice = await reportOf(reports, sid, { mode: 'slice', windowSec: '10' });
      const parts = slice.manifest.artifacts.recording.parts;
      expect(parts).to.have.length(17);
      expect(parts[0]).to.deep.include({ artifactId: 'part-01', cut: false, file: null });
      expect(parts.slice(1).every((p: any) => p.cut && p.included)).to.equal(true);
      expect(parts[16].file).to.equal('recording/part17.mp4');
      expect(slice.manifest.warnings.join(' ')).to.contain(
        'recording/part1.mp4 is not cut to the window (only the last 16 parts in the window are cut)',
      );
    });

    it('says when the recording ended before a slice window', async () => {
      const { sid, end } = await minuteLongSession();
      const early: FakeFile = {
        id: 'part-early',
        kind: 'video',
        name: 'recording.mp4',
        bytes: RECORDING,
        mediaStartedAt: new Date(end - 40_000).toISOString(),
      };
      const reports = new BugReportService({
        db,
        artifacts: fakeArtifacts(() => sid, [early]) as any,
        timeline,
        hubVersion: 'test',
      });
      const slice = await reportOf(reports, sid, { mode: 'slice', windowSec: '10' });
      expect(slice.manifest.artifacts.recording).to.deep.include({ included: false, parts: [] });
      expect(slice.manifest.warnings.join(' ')).to.contain('the recording ended before the window');
    });
  },
);
