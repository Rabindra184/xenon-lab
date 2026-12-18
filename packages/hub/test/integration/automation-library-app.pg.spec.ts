/**
 * A library app named in an Appium session's capabilities (`appium:app: xenon://<id>`, ADR-0060),
 * through the Hub's `/wd/hub`: resolved before a device is leased, fetched by the Node inside
 * `automation.start`, handed to Appium as the path the Node answers, and never shown as that path
 * or the signed URL to the client, the database or the audit trail.
 *
 * App rows are seeded directly: `startParams` only presigns the download, which is computed
 * locally, so no object store is needed. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { DeviceState } from '@xenon-device-management/core';
import {
  APP_START_ALLOWANCE_MS,
  AUTOMATION_APP,
  AutomationService,
} from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { AppLibraryService } from '../../src/apps/AppLibraryService';
import { ArtifactService } from '../../src/artifacts/ArtifactService';
import { ArtifactStore } from '../../src/artifacts/ArtifactStore';
import type { ArtifactStorageConfig } from '../../src/artifacts/config';
import { AuditService } from '../../src/audit/AuditService';
import { categorizeFailure } from '../../src/failures/failureCategories';
import type { Principal } from '../../src/auth/principal';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { StreamTokens } from '../../src/auth/StreamTokens';
import { DeviceAdminService } from '../../src/device/DeviceAdminService';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionCrashService } from '../../src/session/SessionCrashService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = 'org_default';
const NODE_COMMANDS = [
  'lease.grant',
  'lease.end',
  'automation.start',
  'automation.stop',
  'session.metrics',
  AUTOMATION_APP,
];
const CAN_APP = ['automation.start', AUTOMATION_APP, 'app.install'];
const FAKE_PATHS = '/fake/session-apps';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const storage: ArtifactStorageConfig = {
  bucket: 'xenon-library-app-test',
  region: 'us-east-1',
  // Never contacted: presigning a GET is computed locally.
  endpoint: 'http://127.0.0.1:9',
  publicEndpoint: 'http://127.0.0.1:9',
  accessKeyId: 'test',
  secretAccessKey: 'test-secret',
  forcePathStyle: true,
  sse: 'AES256',
  uploadTtlSeconds: 300,
  downloadTtlSeconds: 60,
  maxBytes: 1024 * 1024,
  createBucket: false,
};

const engineer = (extra: Partial<Principal> = {}): Principal => ({
  orgId: ORG,
  actor: { type: 'service_account', id: 'sa-ci' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
  ...extra,
});

(TEST_DATABASE_URL ? describe : describe.skip)(
  'A library app in appium:app through /wd/hub (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let automation: AutomationService;
    let sessions: LeasedSessionService;
    let leases: LeaseService;
    let timeline: CommandTimeline;
    let crashes: SessionCrashService;
    let store: ArtifactStore;
    let library: AppLibraryService;
    let node: FakeNode;
    let thresholdsKept: string[] = [];
    // Every ended session's device is cleaned before it is free again (ADR-0013).
    let cleanup: DeviceCleanupService | undefined;
    // Off once a test ends: a session ended late must not sweep tables a later test dropped.
    let cleaning = false;

    const commandsOf = (type: string) => node.commands.filter((c) => c.command_type === type);
    const startOf = () => commandsOf('automation.start').at(-1)!;
    const stateOf = async (udid: string) => {
      // Finish any cleanup round first: a device is only back once its Node has wiped it.
      await cleanup?.sweep();
      await cleanup?.idle();
      return (await db.device.findFirst({ where: { udid } })).lifecycleState;
    };
    const body = (reply: { body: string }) => JSON.parse(reply.body);
    const appiumCreates = () =>
      node.tunnelRequests.filter((r) => r.method === 'POST' && r.path === '/session');
    const forwarded = () =>
      JSON.parse(appiumCreates().at(-1)!.body!).capabilities.alwaysMatch as Record<string, any>;
    /** Audit rows are append-only: each test reads only the ones written after it began. */
    let auditFloor = 0n;
    const audits = (where: Record<string, unknown> = {}) =>
      db.auditEvent.findMany({
        where: { id: { gt: auditFloor }, ...where },
        orderBy: { id: 'asc' },
      });
    const appAudits = () => audits({ action: 'app.install' });
    /** The reason the session ended with, and that the Hub files it as one that never started. */
    async function endedNotStarted(reason: string, sessionId?: string) {
      const request = sessionId
        ? await db.sessionRequest.findUnique({ where: { id: sessionId } })
        : await db.sessionRequest.findFirst({ orderBy: { queuedAt: 'desc' } });
      expect(request.failureReason).to.equal(reason);
      expect(categorizeFailure(request.failureReason, [])).to.equal('SESSION_NOT_STARTED');
    }

    async function until(what: string, check: () => Promise<boolean> | boolean) {
      for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await sleep(25);
      }
      throw new Error(`timed out waiting for ${what}`);
    }

    /** Neither the Node's path nor the signed URL (nor any signature) is in `text`. */
    function noLeak(what: string, text: string, url?: string) {
      expect(text, what).to.not.contain(FAKE_PATHS);
      expect(text, what).to.not.contain('X-Amz-Signature');
      if (url) expect(text, what).to.not.contain(url);
    }

    interface Device {
      udid: string;
      platform?: string;
      deviceType?: string;
      capabilities?: string[];
    }

    async function start(
      options: Partial<ConstructorParameters<typeof AutomationService>[0]> = {},
      setup: { supportedCommands?: string[]; devices?: Device[] } = {},
    ) {
      const app = express();
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      crashes = new SessionCrashService({ db });
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500, crashes });
      gateway.attach(server);
      const audit = new AuditService(db);
      leases = new LeaseService(db);
      cleanup?.stop(); // a test that starts twice keeps one sweeping service, not two
      cleanup = new DeviceCleanupService({ db, gateway, retryDelayMs: 50 });
      sessions = new LeasedSessionService({
        leases,
        queue: new SessionQueue(db),
        gateway,
        history: new SessionHistory(db),
        // A failed start must never count towards quarantine: one failure would show it here.
        deviceAdmin: new DeviceAdminService(db, { quarantineAfterFailures: 1 }),
        audit,
        cleanup: { kick: () => (cleaning ? cleanup?.kick() : undefined) },
      });
      // As the Hub does: a cleaned device serves whoever waits for one.
      const served = sessions;
      cleanup.on('cleaned', () => void served.dispatch().catch(() => undefined));
      cleanup.start(50);
      cleaning = true;
      timeline = new CommandTimeline(db);
      automation = new AutomationService({
        db,
        gateway,
        sessions,
        timeline,
        audit,
        history: new SessionHistory(db),
        apps: library,
        performance: {
          expect: async (_org: string, sessionId: string) => {
            thresholdsKept.push(sessionId);
          },
          assert: async () => ({ ok: true }) as any,
        },
        startTimeoutMs: 3_000,
        ...options,
      });
      automation.attach(server);
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await node.connect({
        name: 'mac-1',
        enrollmentToken: 'enroll',
        supportedCommands: setup.supportedCommands ?? NODE_COMMANDS,
      });
      const stored = once(gateway, 'inventory');
      node.inventory(
        (setup.devices ?? [{ udid: 'pixel' }]).map((d) => ({
          udid: d.udid,
          platform: (d.platform ?? 'android') as any,
          ...(d.deviceType ? { device_type: d.deviceType } : {}),
          capabilities: d.capabilities ?? CAN_APP,
        })) as any,
      );
      await stored;
    }

    async function seedApp(
      options: {
        platform?: 'android' | 'ios';
        packageId?: string;
        teamId?: string | null;
        buildTarget?: 'device' | 'simulator';
      } = {},
    ): Promise<{ id: string; packageId: string; sha256: string }> {
      const id = randomUUID();
      const artifactId = randomUUID();
      const platform = options.platform ?? 'android';
      const packageId = options.packageId ?? `com.example.shop${Math.floor(Math.random() * 1e6)}`;
      const sha256 = randomUUID().replace(/-/g, '').repeat(2);
      await db.artifact.create({
        data: {
          id: artifactId,
          organizationId: ORG,
          kind: 'app',
          status: 'AVAILABLE',
          objectKey: `orgs/${ORG}/artifacts/${artifactId}`,
          contentType: 'application/vnd.android.package-archive',
          sizeBytes: 4096n,
          sha256,
          name: 'shop.apk',
          createdByType: 'service_account',
          createdById: 'sa-ci',
        },
      });
      await db.libraryApp.create({
        data: {
          id,
          organizationId: ORG,
          artifactId,
          platform,
          packageId,
          name: 'shop.apk',
          sizeBytes: 4096n,
          sha256,
          createdByType: 'service_account',
          createdById: 'sa-ci',
          teamId: options.teamId ?? null,
          buildTarget: options.buildTarget ?? 'device',
        },
      });
      return { id, packageId, sha256 };
    }

    const create = (caps: Record<string, unknown>, principal = engineer()) =>
      automation.newSession(principal, {
        capabilities: {
          alwaysMatch: { 'xenon:queueTimeoutMs': 1_500, ...caps },
          firstMatch: [{}],
        },
      });

    before(() => {
      testDb = createTestDb('automation_library_app_test');
      db = testDb.db;
      store = new ArtifactStore(storage);
      library = new AppLibraryService({
        db,
        artifacts: new ArtifactService(db, store, storage),
        maxBytes: storage.maxBytes,
        visibility: new TeamVisibility(db),
      });
    });

    after(async () => {
      store?.close();
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      thresholdsKept = [];
      auditFloor = (await db.auditEvent.aggregate({ _max: { id: true } }))._max.id ?? 0n;
      for (const table of [
        'sessionCrash',
        'sessionCommand',
        'session',
        'sessionRequest',
        'deviceLease',
        'device',
        'node',
        'libraryApp',
        'artifact',
        'team',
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

    it('installs the named build through the Node and shows the client only its reference', async () => {
      await start();
      const app = await seedApp();
      const reference = `xenon://${app.id}`;
      const reply = await create({ platformName: 'Android', 'appium:app': reference });
      expect(reply.status, reply.body).to.equal(200);
      const appiumId = body(reply).value.sessionId;

      // Appium gets the Node's file, never the reference or the Hub's binding.
      expect(forwarded()['appium:app']).to.equal(`${FAKE_PATHS}/${app.id}.apk`);
      expect(forwarded()).to.not.have.property('xenon:libraryApp');
      // The Node gets the build to fetch, and the app to stop and sample.
      const [sent] = node.startApps;
      expect(sent).to.include({ app_id: app.id, sha256: app.sha256, package_id: app.packageId });
      expect(sent.download.url).to.match(/^http:\/\/127\.0\.0\.1:9\//);
      const url: string = sent.download.url;
      expect(startOf().params.app_package).to.equal(app.packageId);
      expect(startOf().params.metrics).to.deep.equal({ app_package: app.packageId });
      expect(startOf().params.app).to.deep.equal(sent);

      // The client sees its own reference.
      expect(body(reply).value.capabilities['appium:app']).to.equal(reference);
      noLeak('reply', reply.body, url);

      const sessionId = startOf().params.session_id as string;
      const request = await db.sessionRequest.findUnique({ where: { id: sessionId } });
      const stored = JSON.stringify(request.capabilities);
      expect(stored).to.contain(reference);
      noLeak('stored request', stored, url);
      await timeline.flush();
      const history = await db.session.findUnique({ where: { id: sessionId } });
      expect(history.sessionCapabilities).to.contain(reference);
      noLeak('session capabilities', history.sessionCapabilities, url);
      noLeak('desired capabilities', history.desiredCapabilities, url);
      const rows = await db.sessionCommand.findMany({ where: { sessionId } });
      expect(rows.length).to.be.greaterThan(0);
      noLeak('timeline', JSON.stringify(rows), url);

      const installs = await appAudits();
      expect(installs).to.have.length(1);
      expect(installs[0]).to.include({ outcome: 'success', targetType: 'app', targetId: app.id });
      expect(installs[0].detail).to.deep.include({
        via: 'capability',
        packageId: app.packageId,
        sessionId,
        udid: 'pixel',
      });
      noLeak(
        'audit trail',
        JSON.stringify(await audits(), (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
        url,
      );

      await automation.command(engineer(), 'DELETE', appiumId, '');
      expect(commandsOf('automation.stop')).to.have.length(1);
    });

    it("installs it for an agent's WebDriver token, as xenon_list_apps tells it to (ADR-0030)", async () => {
      await start();
      const app = await seedApp();
      // The credential in xenon_session_capabilities' remoteServerUrl, resolved as /wd/hub does.
      const tokens = new StreamTokens(['t'.repeat(32)]);
      const { token } = tokens.mintWebDriver(
        engineer({ keyId: 'key-agent' }),
        { kind: 'key', keyId: 'key-agent' },
        60_000,
      );
      const resolver = new PrincipalResolver({
        bootstrapKey: null,
        devMode: false,
        streamTokens: tokens,
        minters: {
          keyById: async (id) => (id === 'key-agent' ? engineer({ keyId: 'key-agent' }) : null),
          sessionById: async () => null,
          user: async () => null,
        },
      });
      const agent = (await resolver.resolve({ kind: 'webdriver_token', token }))!;
      expect(agent.via).to.equal('webdriver_token');

      const reply = await create(
        { platformName: 'Android', 'appium:app': `xenon://${app.id}` },
        agent,
      );
      expect(reply.status, reply.body).to.equal(200);
      expect(forwarded()['appium:app']).to.equal(`${FAKE_PATHS}/${app.id}.apk`);
      await automation.command(agent, 'DELETE', body(reply).value.sessionId, '');
    });

    it('reads the reference from inside appium:options, with an upper-case bare id', async () => {
      await start();
      const app = await seedApp();
      const written = app.id.toUpperCase();
      const reply = await create({ platformName: 'Android', 'appium:options': { app: written } });
      expect(reply.status, reply.body).to.equal(200);
      expect(forwarded()['appium:options'].app).to.equal(`${FAKE_PATHS}/${app.id}.apk`);
      expect(forwarded()).to.not.have.property('appium:app');
      expect(node.startApps[0].app_id).to.equal(app.id);
      expect(body(reply).value.capabilities['appium:options'].app).to.equal(written);
      noLeak('reply', reply.body);
    });

    it('refuses before any device is leased, auditing each refusal', async () => {
      await start({ apps: undefined });
      const app = await seedApp();
      const noLibrary = await create({
        platformName: 'Android',
        'appium:app': `xenon://${app.id}`,
      });
      expect(noLibrary.status).to.equal(400);
      expect(body(noLibrary).value.message).to.contain('no app library');
      await automation.close();
      await node.crash();
      await gateway.close();
      await new Promise((resolve) => server.close(resolve));

      await start();
      const unknown = await create({
        platformName: 'Android',
        'appium:app': `xenon://${randomUUID()}`,
      });
      expect(unknown.status).to.equal(400);
      expect(body(unknown).value.message).to.contain('unknown app');

      const team = await db.team.create({ data: { organizationId: ORG, name: 'other-team' } });
      const theirs = await seedApp({ teamId: team.id });
      const hidden = await create({
        platformName: 'Android',
        'appium:app': `xenon://${theirs.id}`,
      });
      expect(hidden.status).to.equal(400);
      expect(hidden.body, 'hidden and nonexistent answer alike').to.equal(unknown.body);

      const wrongPlatform = await create({
        platformName: 'iOS',
        'appium:app': `xenon://${app.id}`,
      });
      expect(wrongPlatform.status).to.equal(400);
      expect(body(wrongPlatform).value.message).to.contain('android');

      const noRead = await create(
        { platformName: 'Android', 'appium:app': `xenon://${app.id}` },
        engineer({ scopes: ['sessions:create'] }),
      );
      expect(noRead.status).to.equal(403);
      expect(body(noRead).value.message).to.contain('artifacts:read');

      const malformed = await create({ platformName: 'Android', 'appium:app': 'xenon://nope' });
      expect(malformed.status).to.equal(400);

      expect(commandsOf('lease.grant'), 'no device was leased').to.have.length(0);
      expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
      expect(await db.sessionRequest.count(), 'nothing was queued').to.equal(0);
      const installs = await appAudits();
      expect(installs.map((a: any) => a.outcome)).to.deep.equal(Array(6).fill('failure'));
      expect(installs.every((a: any) => a.detail?.via === 'capability')).to.equal(true);
    });

    it('fills in platformName from the app, so an APK lands on an Android device', async () => {
      await start({}, { devices: [{ udid: 'aaa-iphone', platform: 'ios' }, { udid: 'pixel' }] });
      const app = await seedApp();
      const reply = await create({ 'appium:app': `xenon://${app.id}` });
      expect(reply.status, reply.body).to.equal(200);
      expect(startOf().device_udid).to.equal('pixel');
      expect(String(forwarded().platformName).toLowerCase()).to.equal('android');
    });

    it('pins a simulator build to a simulator, even when the client sends xenon:deviceType null', async () => {
      await start(
        {},
        {
          devices: [
            { udid: 'aaa-iphone', platform: 'ios', deviceType: 'real' },
            { udid: 'sim-1', platform: 'ios', deviceType: 'simulator' },
          ],
        },
      );
      const app = await seedApp({
        platform: 'ios',
        packageId: 'com.example.Sim',
        buildTarget: 'simulator',
      });
      const reply = await create({ 'appium:app': `xenon://${app.id}`, 'xenon:deviceType': null });
      expect(reply.status, reply.body).to.equal(200);
      expect(startOf().device_udid).to.equal('sim-1');
      expect(forwarded().platformName).to.equal('iOS');
    });

    it('still refuses a malformed xenon:capabilities, as it does without a library app', async () => {
      await start();
      const app = await seedApp();
      const reply = await create({
        platformName: 'Android',
        'appium:app': `xenon://${app.id}`,
        'xenon:capabilities': 5,
      });
      expect(reply.status, reply.body).to.equal(400);
      expect(body(reply).value.message).to.contain('xenon:capabilities');
      expect(commandsOf('lease.grant'), 'no device was leased').to.have.length(0);
    });

    it('grants only a device that can fetch a library app, and waits when none can', async () => {
      await start(
        {},
        {
          devices: [
            { udid: 'a-old', capabilities: ['automation.start', 'app.install'] },
            { udid: 'b-new' },
          ],
        },
      );
      const app = await seedApp();
      const reply = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      expect(reply.status, reply.body).to.equal(200);
      expect(startOf().device_udid).to.equal('b-new');

      const stored = once(gateway, 'inventory');
      node.inventory([
        { udid: 'a-old', capabilities: ['automation.start', 'app.install'] },
        { udid: 'b-new', capabilities: ['automation.start', 'app.install'] },
      ] as any);
      await stored;
      await automation.command(engineer(), 'DELETE', body(reply).value.sessionId, '');
      const waited = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      expect(waited.status).to.equal(500);
      expect(body(waited).value.message).to.contain('could not allocate a device');
      const request = await db.sessionRequest.findFirst({ orderBy: { queuedAt: 'desc' } });
      expect(request.failureReason).to.equal('no_device');
    });

    it("drops a client's own xenon:libraryApp: never stored, believed or forwarded", async () => {
      await start();
      const forged = { id: randomUUID(), packageId: 'com.example.forged', devices: ['x'] };
      const reply = await create({
        platformName: 'Android',
        'xenon:libraryApp': forged,
        'appium:options': { 'xenon:libraryApp': forged },
      });
      expect(reply.status, reply.body).to.equal(200);
      const sessionId = startOf().params.session_id as string;
      const request = await db.sessionRequest.findUnique({ where: { id: sessionId } });
      expect(request.capabilities).to.not.have.property('xenon:libraryApp');
      expect(forwarded()).to.not.have.property('xenon:libraryApp');
      expect(forwarded()['appium:options']).to.not.have.property('xenon:libraryApp');
      expect(startOf().params).to.not.have.property('app_package');
      expect(startOf().params).to.not.have.property('app');
    });

    it('refuses after the grant when the app was deleted while the request waited', async () => {
      await start();
      const app = await seedApp();
      const first = await create({ platformName: 'Android' });
      expect(first.status, first.body).to.equal(200);
      const waiting = create({
        platformName: 'Android',
        'appium:app': `xenon://${app.id}`,
        'xenon:queueTimeoutMs': 10_000,
      });
      await until('the request to queue', async () => {
        return (await db.sessionRequest.count({ where: { state: 'QUEUED' } })) === 1;
      });
      await db.libraryApp.delete({ where: { id: app.id } });
      await automation.command(engineer(), 'DELETE', body(first).value.sessionId, '');
      const reply = await waiting;
      expect(reply.status).to.equal(500);
      expect(body(reply).value.error).to.equal('session not created');
      expect(body(reply).value.message).to.contain('unknown app');
      await endedNotStarted('library_app_unavailable');
      expect(commandsOf('automation.start'), 'only the first session started').to.have.length(1);
      expect(node.startApps).to.have.length(0);
      await until('the device to be free', async () => {
        return (await stateOf('pixel')) === DeviceState.AVAILABLE;
      });
      expect((await appAudits()).map((a: any) => a.outcome)).to.deep.equal(['failure']);
    });

    it('refuses on a Node too old to fetch an app, though the device reports it', async () => {
      await start({}, { supportedCommands: NODE_COMMANDS.filter((c) => c !== AUTOMATION_APP) });
      const app = await seedApp();
      const reply = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      expect(reply.status).to.equal(500);
      expect(body(reply).value.message).to.contain('upgrade');
      await endedNotStarted('library_app_unavailable');
      expect(commandsOf('automation.start')).to.have.length(0);
      expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
    });

    it("shows the reference, not the Node's path, when Appium refuses quoting it", async () => {
      await start();
      const app = await seedApp();
      const reference = `xenon://${app.id}`;
      node.appium = (request) => {
        if (request.method !== 'POST' || request.path !== '/session') return undefined;
        const path = JSON.parse(request.body!).capabilities.alwaysMatch['appium:app'];
        return {
          status: 500,
          value: { error: 'session not created', message: `Could not install '${path}'` },
        };
      };
      const reply = await create({ platformName: 'Android', 'appium:app': reference });
      expect(reply.status).to.equal(500);
      expect(body(reply).value.message).to.equal(`Could not install '${reference}'`);
      noLeak('reply', reply.body);
      expect(commandsOf('automation.stop')).to.have.length(1);
      await timeline.flush();
      const rows = await db.sessionCommand.findMany();
      expect(JSON.stringify(rows)).to.contain(reference);
      noLeak('timeline', JSON.stringify(rows));
      const installs = await appAudits();
      expect(installs.map((a: any) => a.outcome)).to.deep.equal(['failure']);
      noLeak(
        'audit',
        JSON.stringify(installs, (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
      );
    });

    // Every code only the Node's fetch answers a start with (crates/xenon-node apps.rs,
    // sim_install.rs); `unsupported` and `invalid_params` are not among them.
    for (const code of ['download_failed', 'checksum_mismatch', 'install_failed', 'invalid_app']) {
      it(`fails the session when the Node refuses the fetch (${code}), and the device keeps its standing`, async () => {
        await start();
        const app = await seedApp();
        node.startAppError = { code, message: 'simulated: could not fetch {url}' };
        const reply = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
        expect(reply.status).to.equal(500);
        expect(body(reply).value.message).to.contain(code);
        const url = node.startApps[0].download.url;
        noLeak('reply', reply.body, url);
        expect(commandsOf('automation.stop'), 'the Node drops the fetch').to.have.length(1);
        const sessionId = startOf().params.session_id as string;
        await endedNotStarted('library_app_failed', sessionId);
        await timeline.flush();
        noLeak('timeline', JSON.stringify(await db.sessionCommand.findMany()), url);
        expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
        const device = await db.device.findFirst({ where: { udid: 'pixel' } });
        expect(device.grantFailures, 'not the device failing').to.equal(0);
        const installs = await appAudits();
        expect(installs.map((a: any) => [a.outcome, a.reason])).to.deep.equal([['failure', code]]);
      });
    }

    it('does not blame the app for a start the Node refuses for another reason (unsupported)', async () => {
      await start();
      const app = await seedApp();
      node.startAppError = { code: 'unsupported', message: 'network capture is not available' };
      const reply = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      expect(reply.status).to.equal(500);
      expect(body(reply).value.message).to.contain('Appium did not start');
      expect(body(reply).value.message).to.not.contain('library app');
      await endedNotStarted('appium_start_failed');
      expect((await appAudits()).map((a: any) => a.reason)).to.deep.equal(['appium_start_failed']);
    });

    it('stops the start on the Node when it goes unanswered with an app', async () => {
      await start();
      const app = await seedApp();
      node.startAppSilent = true;
      const reply = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      expect(reply.status).to.equal(500);
      expect(node.startApps, 'the start carried the app').to.have.length(1);
      expect(commandsOf('automation.stop'), 'the Node drops the fetch').to.have.length(1);
      await endedNotStarted('appium_start_failed');
      expect((await appAudits()).map((a: any) => a.reason)).to.deep.equal(['appium_start_failed']);
    });

    // A path too short or not absolute could match unrelated text in every reply it is scrubbed
    // from; the client is never told the value.
    for (const path of ['', 'shop.apk', '/a.apk', 'session-apps/x/shop.apk', 42]) {
      it(`fails a start that answers no readable path (${JSON.stringify(path)}), and stops it on the Node`, async () => {
        await start();
        const app = await seedApp();
        node.automationStartExtra = { app: { path } };
        const reply = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
        expect(reply.status).to.equal(500);
        expect(body(reply).value.message).to.contain('no readable path');
        if (typeof path === 'string' && path !== '') {
          expect(body(reply).value.message).to.not.contain(path);
        }
        expect(appiumCreates(), 'Appium never asked').to.have.length(0);
        expect(commandsOf('automation.stop')).to.have.length(1);
        await endedNotStarted('appium_start_failed');
      });
    }

    it('honours a provisioning profile that lists more than 64 devices', async () => {
      // xenon:udids takes at most 64; the profile's devices go to the lease as Device.ids.
      const listed = Array.from({ length: 70 }, (_, i) => `ios-${String(i).padStart(2, '0')}`);
      await start(
        {},
        {
          devices: [
            { udid: 'aaa-unlisted', platform: 'ios', deviceType: 'real' },
            ...listed.map((udid) => ({ udid, platform: 'ios', deviceType: 'real' })),
          ],
        },
      );
      const app = await seedApp({ platform: 'ios', packageId: 'com.example.Many' });
      await db.libraryApp.update({
        where: { id: app.id },
        data: {
          signing: {
            platform: 'ios',
            profile: {
              name: 'many',
              uuid: null,
              teamId: 'TEAM123456',
              kind: 'development',
              expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
              devices: listed.map((u) => u.toUpperCase()),
            },
          },
        },
      });
      const reply = await create({ platformName: 'iOS', 'appium:app': `xenon://${app.id}` });
      expect(reply.status, reply.body).to.equal(200);
      expect(startOf().device_udid).to.not.equal('aaa-unlisted');
      expect(listed).to.include(startOf().device_udid);
      const sessionId = startOf().params.session_id as string;
      const request = await db.sessionRequest.findUnique({ where: { id: sessionId } });
      expect(request.capabilities['xenon:libraryApp'].devices).to.have.length(70);
      expect(request.capabilities).to.not.have.property('xenon:udids');
    });

    it('gives a start that carries an app five more minutes', async () => {
      await start();
      const app = await seedApp();
      let began = Date.now();
      const first = await create({ platformName: 'Android' });
      expect(first.status, first.body).to.equal(200);
      const plain = Date.parse(startOf().deadline) - began;
      await automation.command(engineer(), 'DELETE', body(first).value.sessionId, '');
      began = Date.now();
      const withApp = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      expect(withApp.status, withApp.body).to.equal(200);
      const longer = Date.parse(startOf().deadline) - began;
      expect(longer - plain).to.be.closeTo(APP_START_ALLOWANCE_MS, 1_500);
    });

    it('renews the lease while a start outlasts it, and fails the create once it is lost', async () => {
      await start({ leaseTtlMs: 2_000, startRenewIntervalMs: 500 });
      const app = await seedApp();
      node.appium = (request) => {
        if (request.method !== 'POST' || request.path !== '/session') return undefined;
        const capabilities = JSON.parse(request.body!).capabilities.alwaysMatch;
        return { status: 200, value: { sessionId: 'slow-1', capabilities }, delayMs: 4_000 };
      };
      const pending = create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      await until('the grant', () => commandsOf('automation.start').length === 1);
      const granted = (await db.deviceLease.findFirst({ where: { releasedAt: null } })).expiresAt;
      await sleep(3_000);
      expect(await leases.expireDue(), 'nothing was due').to.equal(0);
      const renewed = (await db.deviceLease.findFirst({ where: { releasedAt: null } })).expiresAt;
      expect(renewed.getTime()).to.be.greaterThan(granted.getTime());
      const reply = await pending;
      expect(reply.status, reply.body).to.equal(200);
      await automation.command(engineer(), 'DELETE', 'slow-1', '');

      node.appium = (request) => {
        if (request.method !== 'POST' || request.path !== '/session') return undefined;
        const capabilities = JSON.parse(request.body!).capabilities.alwaysMatch;
        return { status: 200, value: { sessionId: 'slow-2', capabilities }, delayMs: 2_000 };
      };
      const lost = create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      await until('the second grant', () => commandsOf('automation.start').length === 2);
      await sessions.end(startOf().params.session_id as string, ORG, 'ended_by_test', 'failed');
      const refused = await lost;
      expect(refused.status).to.equal(500);
      expect(
        node.tunnelRequests.some((r) => r.method === 'DELETE' && r.path === '/session/slow-2'),
        'the Appium session was deleted',
      ).to.equal(true);
    });

    it("scrubs the Node's path from later replies and from the inspector's reads", async () => {
      await start();
      const app = await seedApp();
      const reference = `xenon://${app.id}`;
      const path = `${FAKE_PATHS}/${app.id}.apk`;
      node.appium = (request) => {
        if (request.method === 'GET' && /^\/session\/[^/]+$/.test(request.path)) {
          return { status: 200, value: { 'appium:app': path } };
        }
        if (request.method === 'GET' && /\/source$/.test(request.path)) {
          return { status: 200, value: `<hierarchy app="${path}"/>` };
        }
        return undefined;
      };
      const reply = await create({ platformName: 'Android', 'appium:app': reference });
      expect(reply.status, reply.body).to.equal(200);
      const appiumId = body(reply).value.sessionId;
      const later = await automation.command(engineer(), 'GET', appiumId, '');
      expect(body(later).value['appium:app']).to.equal(reference);
      const sessionId = startOf().params.session_id as string;
      const target = automation.inspectTarget(ORG, sessionId, 5_000)!;
      const source = await target.request('GET', `/session/${appiumId}/source`);
      expect(source.reply.body).to.contain(reference);
      noLeak('inspector', source.reply.body);
    });

    it("files a crash of the library app's package as the session's app", async () => {
      await start();
      const app = await seedApp({ packageId: 'com.example.crashy' });
      const reply = await create({ platformName: 'Android', 'appium:app': `xenon://${app.id}` });
      expect(reply.status, reply.body).to.equal(200);
      const sessionId = startOf().params.session_id as string;
      node.send('session.crash', {
        session_id: sessionId,
        kind: 'crash',
        process: 'com.example.crashy',
        pid: 4242,
        at: Date.now(),
        summary: 'java.lang.IllegalStateException: boom',
        source: 'logcat',
      });
      await until('the crash', async () => (await db.sessionCrash.count()) === 1);
      const [crash] = await crashes.list(ORG, sessionId);
      expect(crash.app).to.equal(true);
    });

    it("takes the library app as the session's app for app limits", async () => {
      await start();
      const app = await seedApp();
      const reply = await create({
        platformName: 'Android',
        'appium:app': `xenon://${app.id}`,
        'xenon:performanceThresholds': { appMemMb: 400 },
      });
      expect(reply.status, reply.body).to.equal(200);
      expect(thresholdsKept).to.deep.equal([startOf().params.session_id]);
    });

    it('passes any other appium:app to Appium as written', async () => {
      await start();
      const reply = await create({ platformName: 'Android', 'appium:app': 'https://x/a.apk' });
      expect(reply.status, reply.body).to.equal(200);
      expect(forwarded()['appium:app']).to.equal('https://x/a.apk');
      expect(startOf().params).to.not.have.property('app');
      expect(node.startApps).to.have.length(0);
      expect(await appAudits()).to.have.length(0);
    });
  },
);
