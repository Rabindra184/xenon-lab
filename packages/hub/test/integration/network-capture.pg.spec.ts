/**
 * Network capture on /wd/hub (docs/adr/0034): the plugin's xe:interceptor and scripts through a
 * fake Node, what is refused, who may read a capture, and the Nodes' CA bundle. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { makeV1ArtifactRouter } from '../../src/routers/v1-artifact.router';
import { makeNetworkCaptureRouter } from '../../src/routers/v1-network-capture.router';
import { ArtifactService } from '../../src/artifacts/ArtifactService';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { RunHistory } from '../../src/session/RunHistory';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { NetworkLiveService } from '../../src/session/NetworkLiveService';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'capture-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = [
  'lease.grant',
  'lease.end',
  'automation.start',
  'automation.stop',
  'network.capture',
];
const PEM =
  '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIFWGVub24wCgYIKoZIzj0EAwIw\n-----END CERTIFICATE-----\n';

(TEST_DATABASE_URL ? describe : describe.skip)('Network capture (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let automation: AutomationService;
  let sessions: LeasedSessionService;
  let node: FakeNode;
  const audited: any[] = [];

  const wd = () => request(server);
  const captureCommands = () => node.commands.filter((c) => c.command_type === 'network.capture');

  // Every ended session's device is cleaned before it is free again (ADR-0013).
  let cleanup: DeviceCleanupService | undefined;
  // Off once a test ends: a session ended late must not sweep tables a later test dropped.
  let cleaning = false;

  async function start(
    capabilities: string[] = ['automation.start', 'network.capture'],
    supportedCommands = COMMANDS,
    platform: 'android' | 'ios' = 'android',
  ) {
    const app = express();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
    gateway.attach(server);
    cleanup?.stop(); // a test that starts twice keeps one sweeping service, not two
    cleanup = new DeviceCleanupService({ db, gateway, retryDelayMs: 50 });
    sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      gateway,
      history: new SessionHistory(db),
      cleanup: { kick: () => (cleaning ? cleanup?.kick() : undefined) },
    });
    // As the Hub does: a cleaned device serves whoever waits for one.
    const served = sessions;
    cleanup.on('cleaned', () => void served.dispatch().catch(() => undefined));
    cleanup.start(50);
    cleaning = true;
    automation = new AutomationService({
      db,
      gateway,
      sessions,
      timeline: new CommandTimeline(db),
      history: new SessionHistory(db),
      startTimeoutMs: 3_000,
      audit: { record: async (e: any) => void audited.push(e) },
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
    await node.connect({
      name: 'mac-1',
      enrollmentToken: 'enroll',
      supportedCommands,
      captureCaPem: PEM,
    });
    const stored = once(gateway, 'inventory');
    node.inventory([{ udid: 'pixel', platform, capabilities }] as any);
    await stored;
  }

  const open = (caps: Record<string, unknown>) =>
    wd()
      .post('/wd/hub/session')
      .set('Authorization', BASIC)
      .send({
        capabilities: {
          alwaysMatch: { platformName: 'Android', 'xenon:queueTimeoutMs': 1_500, ...caps },
          firstMatch: [{}],
        },
      });
  const script = (id: string, name: string, args: unknown[] = []) =>
    wd()
      .post(`/wd/hub/session/${id}/execute/sync`)
      .set('Authorization', BASIC)
      .send({ script: `xenon: ${name}`, args });
  const quit = (id: string) => wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC);

  before(() => {
    testDb = createTestDb('network_capture_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    audited.length = 0;
    for (const table of [
      'artifact',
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
    await node?.crash();
    await automation?.close();
    // After the last session has ended: nothing kicks a sweep once the tables are gone.
    cleaning = false;
    cleanup?.stop();
    await cleanup?.idle();
    await gateway?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  /** The sessions once each has its `captureCa`, which is saved after the create is answered. */
  async function withCaptureCa(ids: string[]): Promise<any[]> {
    const until = Date.now() + 5_000;
    for (;;) {
      const rows = await db.session.findMany({ where: { id: { in: ids } } });
      const saved = rows.filter((r: any) => r.captureCa !== null).length;
      if (saved === ids.length || Date.now() > until) return rows;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("audits whether the Node put its CA in the emulator's trust store (XEN-136)", async () => {
    await start();
    node.automationStartExtra = { capture: { ca: 'installed' } };
    const first = await open({ 'xe:interceptor': true }).expect(200);
    await quit(first.body.value.sessionId).expect(200);
    node.automationStartExtra = { capture: { ca: 'not_installed', reason: 'no_root' } };
    const second = await open({ 'xe:interceptor': true }).expect(200);
    await quit(second.body.value.sessionId).expect(200);
    // A real Android phone set up once with xenon-node android-capture-setup.
    node.automationStartExtra = { capture: { ca: 'not_installed', reason: 'user_ca' } };
    const userCa = await open({ 'xe:interceptor': true }).expect(200);
    // The Node answers user_ca only to a Hub that says it reads it: an older Hub's strict parse
    // would drop the whole start answer.
    const starts = node.commands.filter((c) => c.command_type === 'automation.start');
    expect((starts[starts.length - 1].params as any).capture.user_ca).to.equal(true);
    await quit(userCa.body.value.sessionId).expect(200);
    // A malformed answer is never read as installed.
    node.automationStartExtra = { capture: { ca: 'yes' } };
    const third = await open({ 'xe:interceptor': true }).expect(200);
    await quit(third.body.value.sessionId).expect(200);
    expect(
      audited
        .filter((e) => e.action === 'session.network_capture')
        .map((e) => [e.detail.caInstalled, e.detail.caReason]),
    ).to.deep.equal([
      [true, undefined],
      [false, 'no_root'],
      [false, 'user_ca'],
      [false, undefined],
    ]);
    // Kept with each session, so its Network panel says what to do about unread HTTPS.
    // The history row is the Hub's session (the audit's target), not Appium's session id.
    const ids = audited
      .filter((e) => e.action === 'session.network_capture')
      .map((e) => e.target.id as string);
    const rows = await withCaptureCa(ids);
    expect(ids.map((id) => rows.find((r: any) => r.id === id)?.captureCa)).to.deep.equal([
      'installed',
      'no_root',
      'user_ca',
      'unknown',
    ]);
    const listed = await new RunHistory(db).list(BOOTSTRAP_PRINCIPAL.orgId, { limit: 10 });
    expect(listed.sessions.find((s) => s.id === ids[2])?.captureCa).to.equal('user_ca');
    // A session that does not capture has none.
    const plain = await open({}).expect(200);
    await quit(plain.body.value.sessionId).expect(200);
    const others = await db.session.findMany({ where: { id: { notIn: ids } } });
    expect(others.map((r: any) => r.captureCa)).to.deep.equal([null]);
  });

  it("starts a capture from the plugin's xe:interceptor, audited, and answers its scripts", async () => {
    await start();
    const mock = {
      match: { url: 'https://api.example.com/**' },
      respondWith: { status: 200, body: { ok: 1 } },
    };
    const created = await open({
      'xe:interceptor': { captureBodies: false, mocks: [mock], includeHosts: ['**.example.com'] },
    }).expect(200);
    const id = created.body.value.sessionId;
    const [startCmd] = node.commands.filter((c) => c.command_type === 'automation.start');
    expect(startCmd.params.capture).to.deep.equal({
      capture_bodies: false,
      buffer: 1000,
      include_hosts: ['**.example.com'],
      exclude_hosts: [],
      mocks: [mock],
      user_ca: true,
    });
    // This (older-style) Node said nothing about its CA: not installed, no reason.
    expect(audited.map((e) => [e.action, e.detail.mocks, e.detail.caInstalled])).to.deep.equal([
      ['session.network_capture', 1, false],
    ]);
    expect(audited[0].detail).to.not.have.property('caReason');

    const added = await script(id, 'addMock', [
      { match: { url: 'http://x.test/*' }, respondWith: { status: 503 } },
    ]).expect(200);
    expect(added.body.value).to.equal('mock-1');
    await script(id, 'addMock', [{ match: {} }]).expect(400);
    await script(id, 'removeMock', [{ id: 'mock-1' }]).expect(200);
    await script(id, 'removeMock', [{}]).expect(400);
    node.captureAnswer = () => [{ method: 'GET', url: 'https://api.example.com/x', status: 200 }];
    const requests = await script(id, 'getRequests').expect(200);
    expect(requests.body.value[0]).to.include({ url: 'https://api.example.com/x' });
    expect(captureCommands().map((c) => c.params.action)).to.deep.equal([
      'add_mock',
      'remove_mock',
      'get_requests',
    ]);
    const [grant] = node.commands.filter((c) => c.command_type === 'lease.grant');
    expect(captureCommands()[0].fencing_token).to.equal(grant.fencing_token);
    // Offline would not be offline while the capture proxy is up.
    await script(id, 'setNetworkProfile', ['Offline']).expect(400);
    // Nor airplane mode (docs/adr/0032).
    const airplane = await script(id, 'setAirplaneMode', [{ enabled: true }]).expect(400);
    expect(airplane.body.value.message).to.contain('captures its traffic');
    await quit(id).expect(200);
    const notes = await db.sessionCommand.findMany({
      where: { name: { startsWith: 'network capture' } },
      orderBy: { seq: 'asc' },
    });
    // Three scripts answered and two refused (code only), none with its arguments or answer.
    expect(notes.map((n: any) => [n.status, n.detail, n.message])).to.deep.equal([
      [null, null, null],
      [400, null, null],
      [null, null, null],
      [400, null, null],
      [null, null, null],
    ]);
  });

  it('refuses what cannot be captured, leasing nothing', async () => {
    await start();
    const offline = await open({ 'xe:interceptor': {}, 'xe:networkProfile': 'Offline' }).expect(
      400,
    );
    expect(offline.body.value.message).to.contain('Offline');
    const airplane = await open({ 'xe:interceptor': {}, 'xenon:airplaneMode': true }).expect(400);
    expect(airplane.body.value.message).to.contain('xenon:airplaneMode');
    const bad = await open({ 'xe:interceptor': { mocks: [{ match: { url: 'x' } }] } }).expect(400);
    expect(bad.body.value.message).to.contain('respondWith');
    expect(await db.sessionRequest.count()).to.equal(0);
    // Not capturing: the scripts say so.
    const id = (await open({}).expect(200)).body.value.sessionId;
    await script(id, 'getRequests').expect(400);
    await quit(id);
  });

  it('asks for network.capture on an iPhone too, and matches only an iPhone that lists it', async () => {
    await start(['automation.start'], COMMANDS, 'ios');
    // No iPhone of the organisation is set up: refused at once, not queued to time out.
    const asked = Date.now();
    const without = await open({
      platformName: 'iOS',
      'xenon:queueTimeoutMs': 30_000,
      'xe:interceptor': { enabled: true },
    }).expect(400);
    expect(Date.now() - asked).to.be.below(5_000);
    expect(without.body.value.error).to.equal('invalid argument');
    expect(without.body.value.message).to.equal(
      'No iPhone here is set up for network capture: run xenon-node ios-capture-setup --udid <udid> on its Node and follow the steps it prints (docs/adr/0034)',
    );
    expect(node.commands.filter((c) => c.command_type === 'lease.grant')).to.have.length(0);
    await node.crash();
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
    await db.sessionRequest.deleteMany();
    await start(['automation.start', 'network.capture'], COMMANDS, 'ios');
    const id = (
      await open({ platformName: 'iOS', 'xe:interceptor': { enabled: true } }).expect(200)
    ).body.value.sessionId;
    const started = node.commands.find((c) => c.command_type === 'automation.start');
    expect(started?.params.capture).to.be.an('object');
    await quit(id).expect(200);
  });

  it('queues an iPhone capture while the set-up iPhone is busy', async () => {
    await start(['automation.start', 'network.capture'], COMMANDS, 'ios');
    const first = (
      await open({ platformName: 'iOS', 'xe:interceptor': { enabled: true } }).expect(200)
    ).body.value.sessionId;
    const second = await open({ platformName: 'iOS', 'xe:interceptor': { enabled: true } });
    // Waited its 1.5 s in the queue: not the refusal of a lab with no set-up iPhone.
    expect(second.status).to.not.equal(400);
    expect(JSON.stringify(second.body)).to.not.contain('ios-capture-setup');
    await quit(first).expect(200);
  });

  it('records how an iPhone trusts the capture CA in the audit trail', async () => {
    await start(['automation.start', 'network.capture'], COMMANDS, 'ios');
    const id = (
      await open({ platformName: 'iOS', 'xe:interceptor': { enabled: true } }).expect(200)
    ).body.value.sessionId;
    const entry = audited.find((e) => e.action === 'session.network_capture');
    expect(entry?.detail).to.include({ caInstalled: false, caReason: 'ios_profile' });
    const [row] = await withCaptureCa([entry!.target.id as string]);
    expect(row.captureCa).to.equal('ios_profile');
    await quit(id).expect(200);
  });

  it('never runs a capturing session uncaptured', async () => {
    await start(
      ['automation.start', 'network.capture'],
      ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'],
    );
    const refused = await open({ 'xe:interceptor': true }).expect(500);
    expect(refused.body.value.message).to.contain('does not capture');
    expect(node.commands.filter((c) => c.command_type === 'automation.start')).to.have.length(0);
  });

  it('lets only devices:control read a capture, and serves the Nodes CA bundle', async () => {
    await start();
    const nodeRow = await db.node.findFirst();
    expect(nodeRow.captureCaPem).to.equal(PEM);
    const device = await db.device.findFirst();
    const artifact = await db.artifact.create({
      data: {
        id: 'capture-artifact-1',
        organizationId: 'org_default',
        kind: 'network_capture',
        status: 'AVAILABLE',
        objectKey: 'orgs/org_default/artifacts/x',
        contentType: 'application/json',
        sizeBytes: 10,
        sha256: '0'.repeat(64),
        deviceId: device.id,
        nodeRequestId: 'capture:s1',
        nodeId: nodeRow.id,
        createdByType: 'node',
        createdById: nodeRow.id,
      },
    });
    const as = (principal: Principal) => {
      const app = express();
      app.use((req: any, _res, next) => {
        req.principal = principal;
        next();
      });
      app.use('/artifacts', makeV1ArtifactRouter(new ArtifactService(db, null, null)));
      app.use('/network-capture', makeNetworkCaptureRouter(db));
      return request(app);
    };
    const viewer: Principal = {
      ...BOOTSTRAP_PRINCIPAL,
      role: 'viewer',
      platformAdmin: false,
      actor: { type: 'user', id: 'v' },
    };
    const engineer: Principal = { ...viewer, role: 'engineer', actor: { type: 'user', id: 'e' } };
    expect((await as(viewer).get('/artifacts').expect(200)).body.items).to.deep.equal([]);
    expect(
      (await as(viewer).get('/artifacts?kind=network_capture').expect(200)).body.items,
    ).to.deep.equal([]);
    await as(viewer).get(`/artifacts/${artifact.id}`).expect(404);
    await as(viewer).get(`/artifacts/${artifact.id}/download`).expect(404);
    expect(
      (await as(engineer).get('/artifacts').expect(200)).body.items.map((a: any) => a.id),
    ).to.deep.equal([artifact.id]);
    await as(engineer).get(`/artifacts/${artifact.id}`).expect(200);
    const bundle = await as(viewer).get('/network-capture/ca').expect(200);
    expect(bundle.text).to.equal(PEM);
  });

  it("follows a running session's capture live, for its creator only, while it holds the device", async () => {
    await start();
    const created = await open({ 'xe:interceptor': { captureBodies: true } }).expect(200);
    const appiumId = created.body.value.sessionId;
    // The v1 routes name the Hub's session, the one its lease belongs to.
    const hubId = automation.activeSessions().find((s) => s.appiumId === appiumId)!.sessionId;
    const network = new NetworkLiveService({
      sessions,
      leases: new LeaseService(db),
      gateway,
      audit: { record: async (e: any) => void audited.push(e) },
    });
    const as = (principal: Principal) => {
      const app = express();
      app.use((req: any, _res, next) => {
        req.principal = principal;
        next();
      });
      app.use(
        '/sessions',
        makeV1SessionRouter(sessions, undefined, undefined, undefined, { network }),
      );
      return request(app);
    };
    const creator = BOOTSTRAP_PRINCIPAL;
    const entry = (id: string, status: number, open = false) => ({
      _id: id,
      _open: open,
      request: { method: 'GET', url: `https://api.example.com/${id}` },
      response: { status },
      timings: { blocked: -1, dns: 1, connect: 5, ssl: 3, send: 0, wait: 10, receive: 2 },
    });
    let held: Record<string, any> = { 'e-1': entry('e-1', 0, true), 'e-2': entry('e-2', 200) };
    node.captureAnswer = (params) => {
      if (params.action === 'list_since') {
        const since = Number(params.since);
        const entries = since === 0 ? Object.values(held) : [held['e-1']];
        return {
          seq: since === 0 ? 2 : 3,
          dropped: 0,
          more: false,
          log: { version: '1.2', entries },
        };
      }
      if (params.action === 'get_entry') {
        const e = held[String(params.id)];
        return {
          entry: e ? { ...e, response: { ...e.response, content: { text: '{"ok":1}' } } } : null,
        };
      }
      return { ok: true };
    };
    audited.length = 0;

    const first = await as(creator).get(`/sessions/${hubId}/network/requests`).expect(200);
    expect(first.headers['cache-control']).to.equal('no-store');
    expect(first.body.seq).to.equal(2);
    expect(first.body.entries.map((e: any) => e._id)).to.deep.equal(['e-1', 'e-2']);
    // The open tunnel closes; the next read after the cursor carries it again, same id.
    held = { ...held, 'e-1': entry('e-1', 0, false) };
    const next = await as(creator)
      .get(`/sessions/${hubId}/network/requests?since=2&limit=50`)
      .expect(200);
    expect(next.body.entries).to.have.length(1);
    expect(next.body.entries[0]).to.include({ _id: 'e-1', _open: false });
    const lists = captureCommands().filter((c) => c.params.action === 'list_since');
    expect(lists.map((c) => [c.params.since, c.params.limit])).to.deep.equal([
      [0, 200],
      [2, 50],
    ]);
    const [grant] = node.commands.filter((c) => c.command_type === 'lease.grant');
    expect(lists[0].fencing_token).to.equal(grant.fencing_token);

    const one = await as(creator).get(`/sessions/${hubId}/network/requests/e-2`).expect(200);
    expect(one.body.entry.response.content.text).to.equal('{"ok":1}');
    expect(one.headers['cache-control']).to.equal('no-store');
    await as(creator).get(`/sessions/${hubId}/network/requests/e-9`).expect(404);
    await as(creator).get(`/sessions/${hubId}/network/requests?since=-1`).expect(400);
    await as(creator).get(`/sessions/${hubId}/network/requests?limit=5000`).expect(400);

    // Every read so far, one audit row with no traffic in it; no capture note on the timeline.
    expect(audited.map((e) => e.action)).to.deep.equal(['session.network_live_view']);
    expect(JSON.stringify(audited)).to.not.contain('api.example.com');
    const notes = await db.sessionCommand.findMany({
      where: { name: { startsWith: 'network capture' } },
    });
    expect(notes).to.have.length(0);

    // Who may: a viewer lacks devices:control, another engineer is not the creator, another
    // organisation does not see the session at all.
    const viewer: Principal = {
      ...BOOTSTRAP_PRINCIPAL,
      role: 'viewer',
      platformAdmin: false,
      actor: { type: 'user', id: 'v' },
      via: 'key',
    };
    const engineer: Principal = { ...viewer, role: 'engineer', actor: { type: 'user', id: 'e' } };
    const stranger: Principal = { ...engineer, orgId: 'org_other' };
    await as(viewer).get(`/sessions/${hubId}/network/requests`).expect(403);
    const notMine = await as(engineer).get(`/sessions/${hubId}/network/requests`).expect(403);
    expect(notMine.body.error).to.equal('forbidden');
    await as(engineer).get(`/sessions/${hubId}/network/requests/e-2`).expect(403);
    const elsewhere = await as(stranger).get(`/sessions/${hubId}/network/requests`).expect(404);
    expect(elsewhere.body.error).to.equal('unknown_session');

    // A Node from before the live view refuses the action by name: 409 live_unsupported.
    node.captureAnswer = () => 'error:invalid_params:unknown capture action "list_since"';
    const old = await as(creator).get(`/sessions/${hubId}/network/requests`).expect(409);
    expect(old.body.error).to.equal('live_unsupported');
    node.captureAnswer = () => 'error:not_capturing:no network capture runs on this device';
    expect(
      (await as(creator).get(`/sessions/${hubId}/network/requests`).expect(409)).body.error,
    ).to.equal('not_capturing');
    node.captureAnswer = () => ({ nonsense: true });
    await as(creator).get(`/sessions/${hubId}/network/requests`).expect(502);

    // Once the session has ended, the lease is gone: the artifact is the capture now.
    await quit(appiumId).expect(200);
    const ended = await as(creator).get(`/sessions/${hubId}/network/requests`).expect(409);
    expect(ended.body.error).to.equal('lease_not_held');
  });
});
