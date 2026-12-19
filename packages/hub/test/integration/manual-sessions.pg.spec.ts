/**
 * Manual sessions (the dashboard's take control): the keep rule and the migration's backfill,
 * against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { ArtifactService } from '../../src/artifacts/ArtifactService';
import { MarkError, RecordingMarks } from '../../src/recordings/RecordingMarks';
import { ManualSessionSweeper } from '../../src/retention/ManualSessionSweeper';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { UserService } from '../../src/auth/UserService';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import type { AuditEventInput, AuditSink } from '../../src/audit/AuditService';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import {
  ManualNotKeptError,
  ManualSessions,
  NotSessionCreatorError,
  UNKEPT_MANUAL_SQL,
} from '../../src/session/manualSessions';
import { BACKFILL_SQL } from '../support/manualBackfill';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const V1 = '/xenon/api/v1';
const BOOTSTRAP = 'bootstrap-manual-sessions';
const PASSWORD = 'manual sessions password';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Headers = Record<string, string>;
const OTHER_ORG = 'org_manual_other';

function principal(id: string, extra: Partial<Principal> = {}): Principal {
  return {
    orgId: ORG,
    actor: { type: 'user', id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'cookie',
    ...extra,
  };
}

const TESTER = principal('tester');
const ADMIN = principal('admin', { role: 'org_admin', scopes: ['devices:maintain'] });

class RecordingSink implements AuditSink {
  events: AuditEventInput[] = [];
  async record(event: AuditEventInput): Promise<void> {
    this.events.push(event);
  }
}

(TEST_DATABASE_URL ? describe : describe.skip)('Manual sessions (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let audit: RecordingSink;
  let manual: ManualSessions;

  before(async () => {
    testDb = createTestDb('manual_sessions');
    db = testDb.db;
    await db.organization.create({
      data: { id: OTHER_ORG, name: 'Other', slug: 'org-manual-other' },
    });
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.sessionCommand.deleteMany();
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    audit = new RecordingSink();
    manual = new ManualSessions(db, audit);
  });

  /** A session row and its request, as a lease-only session leaves them. */
  async function seed(
    id: string,
    opts: {
      origin?: 'test' | 'manual';
      name?: string;
      org?: string;
      creator?: string;
      endTime?: Date | null;
      kind?: string;
      groupId?: string | null;
      webdriver?: boolean;
    } = {},
  ): Promise<void> {
    const org = opts.org ?? ORG;
    await db.sessionRequest.create({
      data: {
        id,
        state: 'ENDED',
        capabilities: {},
        leaseTtlMs: 120_000,
        organizationId: org,
        createdByType: 'user',
        createdById: opts.creator ?? 'tester',
        deadlineAt: new Date(Date.now() + 60_000),
        kind: opts.kind ?? 'session',
        groupId: opts.groupId ?? null,
        groupIndex: opts.groupId ? 0 : null,
        webdriver: opts.webdriver ?? false,
      },
    });
    await db.session.create({
      data: {
        id,
        name: opts.name ?? 'Manual control',
        status: 'running',
        desiredCapabilities: '{}',
        sessionCapabilities: '{}',
        nodeId: 'node-1',
        hasLiveVideo: false,
        deviceUdid: 'pixel-9',
        devicePlatform: 'android',
        deviceVersion: '17',
        organizationId: org,
        endTime: opts.endTime ?? null,
      },
    });
    if (opts.origin) {
      await db.$executeRawUnsafe(`UPDATE "Session" SET origin = $1 WHERE id = $2`, opts.origin, id);
    }
  }

  async function row(id: string): Promise<any> {
    const [r] = await db.$queryRawUnsafe(
      `SELECT origin, kept_at, kept_by_type, kept_by_id, kept_reason FROM "Session" WHERE id = $1`,
      id,
    );
    return r;
  }

  it('builds the one unkept fragment every reader shares', () => {
    expect(UNKEPT_MANUAL_SQL('s')).to.equal(`(s.origin = 'manual' AND s.kept_at IS NULL)`);
  });

  it('keep sets kept_at, kept_by and reason once and audits session.keep', async () => {
    await seed('s1', { origin: 'manual' });
    expect(await manual.isUnkept('s1', ORG)).to.equal(true);

    expect(await manual.keep(TESTER, 's1', 'keep')).to.equal('kept');
    const kept = await row('s1');
    expect(kept.kept_at).to.be.instanceOf(Date);
    expect(kept).to.include({ kept_by_type: 'user', kept_by_id: 'tester', kept_reason: 'keep' });
    expect(await manual.isUnkept('s1', ORG)).to.equal(false);

    expect(await manual.keep(TESTER, 's1', 'recording')).to.equal('already');
    expect((await row('s1')).kept_reason).to.equal('keep');

    expect(audit.events).to.have.length(1);
    expect(audit.events[0]).to.deep.include({
      orgId: ORG,
      action: 'session.keep',
      target: { type: 'session', id: 's1' },
      detail: { reason: 'keep' },
    });
    expect(audit.events[0].actor).to.include({ type: 'user', id: 'tester' });
  });

  it('keep by an org admin who did not create it throws NotSessionCreatorError', async () => {
    await seed('s1', { origin: 'manual' });
    let thrown: unknown;
    try {
      await manual.keep(ADMIN, 's1', 'keep');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).to.be.instanceOf(NotSessionCreatorError);
    expect((thrown as NotSessionCreatorError).code).to.equal('not_session_creator');
    expect((await row('s1')).kept_at).to.equal(null);
    expect(audit.events).to.have.length(0);
  });

  it("keep of another organisation's session returns null", async () => {
    await seed('s1', { origin: 'manual', org: OTHER_ORG });
    expect(await manual.keep(TESTER, 's1', 'keep')).to.equal(null);
    expect((await row('s1')).kept_at).to.equal(null);
    expect(await manual.isUnkept('s1', ORG)).to.equal(false);
  });

  it("keep of a test session returns 'not_manual' and changes nothing", async () => {
    await seed('s1', { name: 'login flow' });
    expect(await manual.keep(TESTER, 's1', 'keep')).to.equal('not_manual');
    expect(await row('s1')).to.include({ origin: 'test', kept_at: null, kept_reason: null });
    expect(audit.events).to.have.length(0);
  });

  it("keep holds the session row's lock until the caller's transaction ends", async () => {
    await seed('s1', { origin: 'manual' });
    await db.$transaction(async (tx: any) => {
      expect(await manual.keep(TESTER, 's1', 'keep', tx)).to.equal('kept');
      // What the purge sweeper does: a locked row is skipped, so it cannot delete a kept one.
      const visible = await db.$queryRawUnsafe(
        `SELECT id FROM "Session" WHERE id = 's1' FOR UPDATE SKIP LOCKED`,
      );
      expect(visible).to.have.length(0);
    });
    expect((await row('s1')).kept_reason).to.equal('keep');
  });

  it('beforeStore by the creator keeps with the given reason', async () => {
    await seed('s1', { origin: 'manual' });
    await manual.beforeStore(TESTER, 's1', 'screenshot');
    expect(await row('s1')).to.include({ kept_by_id: 'tester', kept_reason: 'screenshot' });
    expect(audit.events.map((e) => e.detail)).to.deep.equal([{ reason: 'screenshot' }]);
  });

  it('beforeStore by anyone else on an unkept session throws ManualNotKeptError and keeps nothing', async () => {
    await seed('s1', { origin: 'manual' });
    let thrown: unknown;
    try {
      await manual.beforeStore(ADMIN, 's1', 'mark');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).to.be.instanceOf(ManualNotKeptError);
    expect((thrown as ManualNotKeptError).code).to.equal('manual_not_kept');
    expect((await row('s1')).kept_at).to.equal(null);
    expect(audit.events).to.have.length(0);
  });

  it('beforeStore on a kept or test session is a no-op for anyone', async () => {
    await seed('kept', { origin: 'manual' });
    await manual.keep(TESTER, 'kept', 'keep');
    await seed('test', { name: 'login flow' });
    audit.events = [];

    for (const p of [TESTER, ADMIN]) {
      await manual.beforeStore(p, 'kept', 'bookmark');
      await manual.beforeStore(p, 'test', 'recording');
    }
    expect((await row('kept')).kept_reason).to.equal('keep');
    expect(await row('test')).to.include({ origin: 'test', kept_at: null });
    expect(audit.events).to.have.length(0);
  });

  it('a mark or bookmark whose session is purged inside the storing transaction is 404 and stores nothing', async () => {
    await seed('raced-m', { origin: 'manual' });
    await seed('raced-b', { origin: 'manual' });
    // The sweep purges the row after the route has looked the session up, before the insert.
    let purging = '';
    const racing: any = new Proxy(db, {
      get: (target, prop) =>
        prop === '$transaction'
          ? (fn: (tx: any) => Promise<unknown>, opts?: unknown) =>
              target.$transaction(async (tx: any) => {
                await tx.$executeRawUnsafe(`DELETE FROM "Session" WHERE id = $1`, purging);
                return fn(tx);
              }, opts)
          : target[prop],
    });
    const marks = new RecordingMarks({ db: racing, audit, manual: new ManualSessions(racing) });
    const actor = { type: 'user', id: 'tester' };
    const refusal = (attempt: Promise<unknown>) =>
      attempt.then(
        () => null,
        (e) => e,
      );

    purging = 'raced-m';
    const markErr: any = await refusal(
      marks.addMark(
        ORG,
        actor,
        'raced-m',
        {
          at: Date.now(),
          shape: 'rect',
          geometry: { x: 0, y: 0, w: 0.5, h: 0.5 },
          color: '#ff0000',
        },
        TESTER,
      ),
    );
    purging = 'raced-b';
    const bookmarkErr: any = await refusal(
      marks.addBookmark(ORG, actor, 'raced-b', { label: 'here' }, 'user', TESTER),
    );

    for (const err of [markErr, bookmarkErr]) {
      expect(err).to.be.instanceOf(MarkError);
      expect(err).to.include({ status: 404, code: 'not_found' });
    }
    expect(await db.recordingMark.count({ where: { sessionId: 'raced-m' } })).to.equal(0);
    expect(await db.recordingBookmark.count({ where: { sessionId: 'raced-b' } })).to.equal(0);
  });

  it('backfill marks old Manual control lease-only rows without commands as manual and kept with reason backfill', async () => {
    const ended = new Date('2026-11-30T10:00:00.000Z');
    await seed('ended', { endTime: ended });
    await seed('running');
    await seed('grouped', { groupId: 'g1' });
    await seed('other-name', { name: 'login flow' });

    await db.$executeRawUnsafe(BACKFILL_SQL);

    expect(await row('ended')).to.deep.include({
      origin: 'manual',
      kept_at: ended,
      kept_reason: 'backfill',
    });
    const running = await row('running');
    expect(running).to.include({ origin: 'manual', kept_reason: 'backfill' });
    expect(running.kept_at).to.be.instanceOf(Date);
    expect(await row('grouped')).to.include({ origin: 'test', kept_at: null });
    expect(await row('other-name')).to.include({ origin: 'test', kept_at: null });
  });

  it('leaves a row named Manual control that has session_commands as a test', async () => {
    await seed('wd');
    await db.sessionCommand.create({
      data: {
        id: 'cmd-1',
        organizationId: ORG,
        sessionId: 'wd',
        seq: 0,
        kind: 'command',
        name: 'new session',
        startedAt: new Date(),
        durationMs: 5,
      },
    });

    await db.$executeRawUnsafe(BACKFILL_SQL);

    expect(await row('wd')).to.include({ origin: 'test', kept_at: null, kept_reason: null });
  });

  it('leaves a /wd/hub request named Manual control as a test even before its first command', async () => {
    await seed('wd-new', { webdriver: true });

    await db.$executeRawUnsafe(BACKFILL_SQL);

    expect(await row('wd-new')).to.include({ origin: 'test', kept_at: null, kept_reason: null });
  });
  describe('POST /sessions with manual (real Hub)', () => {
    let server: http.Server;
    let node: FakeNode;
    let tester: Headers;
    let testerId: string;
    let serviceKey: Headers;
    let admin: Headers;
    let otherOrgKey: Headers;
    const bootstrap: Headers = { 'X-Xenon-API-Key': BOOTSTRAP };

    const call = (method: string, path: string, headers: Headers, body?: object) => {
      const r = (request(server) as any)[method](path).set(headers);
      return body === undefined ? r : r.send(body);
    };

    before(async () => {
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-manual',
        apiKey: BOOTSTRAP,
        allowedOrigins: [],
        devMode: false,
        // Not the default, so the purge time below proves the configured grace reaches the routes.
        manualSessionGraceHours: 2,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await node.connect({ name: 'mac-manual', enrollmentToken: 'enroll-manual' });
      node.inventory([{ udid: 'm1' }, { udid: 'm2' }]);
      for (let i = 0; i < 200; i++) {
        if ((await db.device.count({ where: { organizationId: ORG } })) === 2) break;
        await sleep(25);
      }

      const users = new UserService(db);
      const u = await users.createUser({
        email: 'tester@example.com',
        name: 'Tester',
        password: PASSWORD,
      });
      await users.addMembership(u.id, ORG, 'engineer');
      testerId = u.id;
      const login = await call(
        'post',
        `${V1}/auth/login`,
        {},
        { email: u.email, password: PASSWORD },
      );
      expect(login.status, JSON.stringify(login.body)).to.equal(200);
      tester = {
        Cookie: String(login.headers['set-cookie'][0]).split(';')[0],
        'X-Xenon-CSRF': login.body.csrfToken,
      };

      const sa = await db.serviceAccount.create({
        data: { organizationId: ORG, name: 'ci', role: 'engineer', createdBy: 'test' },
      });
      const { key } = await new ApiKeyService(db).create({
        orgId: ORG,
        owner: { type: 'service_account', id: sa.id },
        name: 'ci-key',
        scopes: 'all',
      });
      serviceKey = { 'X-Xenon-API-Key': key };

      const a = await users.createUser({
        email: 'admin@example.com',
        name: 'Admin',
        password: PASSWORD,
      });
      await users.addMembership(a.id, ORG, 'org_admin');
      const adminLogin = await call(
        'post',
        `${V1}/auth/login`,
        {},
        { email: a.email, password: PASSWORD },
      );
      expect(adminLogin.status, JSON.stringify(adminLogin.body)).to.equal(200);
      admin = {
        Cookie: String(adminLogin.headers['set-cookie'][0]).split(';')[0],
        'X-Xenon-CSRF': adminLogin.body.csrfToken,
      };

      const otherSa = await db.serviceAccount.create({
        data: { organizationId: OTHER_ORG, name: 'other', role: 'org_admin', createdBy: 'test' },
      });
      const other = await new ApiKeyService(db).create({
        orgId: OTHER_ORG,
        owner: { type: 'service_account', id: otherSa.id },
        name: 'other-key',
        scopes: 'all',
      });
      otherOrgKey = { 'X-Xenon-API-Key': other.key };
    });

    after(async () => {
      await node?.crash();
      // Let the gateway record the Node offline before the database is dropped under it.
      for (let i = 0; i < 80; i++) {
        if ((await db.node.count({ where: { status: 'ONLINE' } })) === 0) break;
        await sleep(25);
      }
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    async function storedRow(id: string): Promise<any> {
      const [r] = await db.$queryRawUnsafe(
        `SELECT s.origin, s.kept_at, s.kept_by_type, s.kept_by_id, s.kept_reason, q.manual
           FROM "Session" s JOIN session_requests q ON q.id = s.id
          WHERE s.id = $1`,
        id,
      );
      return r;
    }

    it("POST /sessions with manual true from a person's cookie is stored manual on the request and the row", async () => {
      const res = await call('post', `${V1}/sessions`, tester, {
        capabilities: { 'appium:udid': 'm1', 'xenon:name': 'Manual control' },
        manual: true,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(res.body.status).to.equal('ALLOCATED');
      expect(await storedRow(res.body.sessionId)).to.include({
        manual: true,
        origin: 'manual',
        kept_at: null,
        kept_reason: null,
      });
      await call('delete', `${V1}/sessions/${res.body.sessionId}`, tester).expect(204);
    });

    it('manual true with xenon:record true starts kept with reason recording', async () => {
      const res = await call('post', `${V1}/sessions`, tester, {
        capabilities: { 'appium:udid': 'm2', 'xenon:record': true },
        manual: true,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      const stored = await storedRow(res.body.sessionId);
      expect(stored).to.include({
        manual: true,
        origin: 'manual',
        kept_by_type: 'user',
        kept_by_id: testerId,
        kept_reason: 'recording',
      });
      expect(stored.kept_at).to.be.instanceOf(Date);
      await call('delete', `${V1}/sessions/${res.body.sessionId}`, tester).expect(204);
    });

    // An OAuth agent's token is a credential on /xenon/mcp only (401 here, ADR-0045); its
    // refusal is the service's, covered in session-history.pg.spec.ts.
    it('manual true is refused 400 manual_not_allowed from a service account key and the bootstrap key', async () => {
      for (const headers of [serviceKey, bootstrap]) {
        const res = await call('post', `${V1}/sessions`, headers, {
          capabilities: { platformName: 'Android' },
          manual: true,
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(400);
        expect(res.body.error).to.equal('manual_not_allowed');
      }
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    it('manual true inside an SDK lease is refused 400 manual_not_allowed, even from a person', async () => {
      const res = await call('post', `${V1}/sessions`, tester, {
        capabilities: { platformName: 'Android', 'xenon:lease': 'lease-of-someone' },
        manual: true,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(400);
      expect(res.body.error).to.equal('manual_not_allowed');
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    it('the session-group and SDK-lease routes refuse a body with manual true, 400 manual_not_allowed', async () => {
      const group = await call('post', `${V1}/session-groups`, tester, {
        devices: [
          { role: 'a', capabilities: { platformName: 'Android' } },
          { role: 'b', capabilities: { platformName: 'Android' } },
        ],
        manual: true,
      });
      expect(group.status, JSON.stringify(group.body)).to.equal(400);
      expect(group.body.error).to.equal('manual_not_allowed');
      for (const prefix of [`${V1}/sdk`, '/xenon/api/sdk']) {
        const lease = await call('post', `${prefix}/leases`, tester, {
          filters: { platform: 'android' },
          manual: true,
        });
        expect(lease.status, `${prefix} ${JSON.stringify(lease.body)}`).to.equal(400);
        expect(lease.body.error).to.equal('manual_not_allowed');
      }
      expect(await db.sessionRequest.count()).to.equal(0);
      expect(await db.sdkLease.count()).to.equal(0);
    });

    /** A manual (or, with `manual: false`, a test) session of the tester on `udid`. */
    async function sessionOf(udid: string, manual = true): Promise<string> {
      const res = await call('post', `${V1}/sessions`, tester, {
        capabilities: { 'appium:udid': udid },
        manual,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.sessionId;
    }
    const end = (id: string) => call('delete', `${V1}/sessions/${id}`, tester).expect(204);
    const bookmark = (id: string, headers: Headers) =>
      call('post', `${V1}/sessions/${id}/bookmarks`, headers, { label: 'here' });

    it('POST keep by the creator keeps; by an org admin is 403 not_session_creator; from another organisation is 404', async () => {
      const id = await sessionOf('m1');

      const refused = await call('post', `${V1}/sessions/${id}/keep`, admin, {});
      expect(refused.status, JSON.stringify(refused.body)).to.equal(403);
      expect(refused.body).to.deep.equal({
        error: 'not_session_creator',
        message: 'Only the person who started this session can keep it',
      });
      const elsewhere = await call('post', `${V1}/sessions/${id}/keep`, otherOrgKey, {});
      expect(elsewhere.status).to.equal(404);
      expect((await storedRow(id)).kept_at).to.equal(null);

      const kept = await call('post', `${V1}/sessions/${id}/keep`, tester, {});
      expect(kept.status, JSON.stringify(kept.body)).to.equal(200);
      expect(kept.body).to.include({ kept: true, keptReason: 'keep' });
      expect(Date.parse(kept.body.keptAt)).to.be.closeTo(Date.now(), 60_000);
      // Again: the stored reason and time, unchanged.
      const again = await call('post', `${V1}/sessions/${id}/keep`, tester, {});
      expect(again.status).to.equal(200);
      expect(again.body).to.deep.equal(kept.body);
      expect(await storedRow(id)).to.include({ kept_by_id: testerId, kept_reason: 'keep' });
      await end(id);
    });

    it("POST keep of the creator's test session is 409 not_manual", async () => {
      const id = await sessionOf('m1', false);
      const res = await call('post', `${V1}/sessions/${id}/keep`, tester, {});
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(res.body.error).to.equal('not_manual');
      expect(await storedRow(id)).to.include({ origin: 'test', kept_at: null });
      await end(id);
    });

    it('a mark by the creator through the route keeps the session with reason mark', async () => {
      const id = await sessionOf('m1');
      const res = await call('post', `${V1}/sessions/${id}/marks`, tester, {
        at: Date.now(),
        shape: 'rect',
        geometry: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
        color: '#ff0000',
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(await storedRow(id)).to.include({ kept_by_id: testerId, kept_reason: 'mark' });
      await end(id);
    });

    it("an admin's bookmark on someone's unkept session is 409 manual_not_kept and stores nothing; once kept it is taken", async () => {
      const id = await sessionOf('m1');
      const refused = await bookmark(id, admin);
      expect(refused.status, JSON.stringify(refused.body)).to.equal(409);
      expect(refused.body).to.deep.equal({
        error: 'manual_not_kept',
        message: 'the tester has not kept this session',
      });
      expect(await db.recordingBookmark.count({ where: { sessionId: id } })).to.equal(0);
      expect((await storedRow(id)).kept_at).to.equal(null);

      await call('post', `${V1}/sessions/${id}/keep`, tester, {}).expect(200);
      expect((await bookmark(id, admin)).status).to.equal(201);
      await end(id);
    });

    it('an upload request for an unkept manual session is refused, also after it ended; kept, it is granted', async () => {
      const id = await sessionOf('m2');
      const { id: nodeId } = await db.node.findFirstOrThrow({ where: { organizationId: ORG } });
      const store = {
        presignUpload: async () => ({
          url: 'http://store.test/put',
          headers: {},
          expiresAt: new Date(Date.now() + 60_000),
        }),
      };
      const artifacts = new ArtifactService(
        db,
        store as any,
        { maxBytes: 1 << 20, sse: 'AES256' },
        null,
        new ManualSessions(db),
      );
      let n = 0;
      const ask = () =>
        artifacts.requestUpload(nodeId, {
          request_id: `manual-upload-${++n}`,
          device_udid: 'm2',
          session_id: id,
          kind: 'device_log',
          content_type: 'text/plain',
          size_bytes: 4,
          sha256: 'ab'.repeat(32),
        });

      const unkept = await ask();
      expect(unkept.status).to.equal('error');
      expect(unkept.error).to.deep.equal({
        code: 'manual_not_kept',
        message: 'the tester has not kept this session',
      });
      await end(id);
      expect((await ask()).error?.code).to.equal('manual_not_kept');
      expect(await db.artifact.count({ where: { sessionId: id } })).to.equal(0);

      await call('post', `${V1}/sessions/${id}/keep`, tester, {}).expect(200);
      expect((await ask()).status).to.equal('ok');
    });

    it('an upload request for a purged manual session is refused; a test session whose row is gone is not', async () => {
      const { id: nodeId } = await db.node.findFirstOrThrow({ where: { organizationId: ORG } });
      const store = {
        presignUpload: async () => ({
          url: 'http://store.test/put',
          headers: {},
          expiresAt: new Date(Date.now() + 60_000),
        }),
      };
      const artifacts = new ArtifactService(
        db,
        store as any,
        { maxBytes: 1 << 20, sse: 'AES256' },
        null,
        new ManualSessions(db),
      );
      let n = 0;
      const ask = (sessionId: string) =>
        artifacts.requestUpload(nodeId, {
          request_id: `purged-upload-${++n}`,
          device_udid: 'm2',
          session_id: sessionId,
          kind: 'device_log',
          content_type: 'text/plain',
          size_bytes: 4,
          sha256: 'ab'.repeat(32),
        });

      const purged = await sessionOf('m2');
      await end(purged);
      // With no grace the sweep must read the clock that stamped the end, this process's: Postgres's
      // may run behind it.
      const now = () => new Date(Date.now() + 1_000);
      expect(await new ManualSessionSweeper({ db, graceMs: 0, now }).sweep()).to.deep.equal({
        purged: 1,
      });
      expect(await db.session.count({ where: { id: purged } })).to.equal(0);
      expect((await ask(purged)).error).to.deep.equal({
        code: 'manual_not_kept',
        message: 'the tester has not kept this session',
      });
      expect(await db.artifact.count({ where: { sessionId: purged } })).to.equal(0);

      // The rule is the manual request's, not a missing row's.
      const test = await sessionOf('m2', false);
      await end(test);
      await db.session.deleteMany({ where: { id: test } });
      expect((await ask(test)).status).to.equal('ok');
    });

    it("recent-manual lists only the caller's unkept rows with purgeAt; another engineer's and admins' calls do not see them", async () => {
      const users = new UserService(db);
      const c = await users.createUser({
        email: 'colleague@example.com',
        name: 'Colleague',
        password: PASSWORD,
      });
      await users.addMembership(c.id, ORG, 'engineer');
      const login = await call(
        'post',
        `${V1}/auth/login`,
        {},
        { email: c.email, password: PASSWORD },
      );
      expect(login.status, JSON.stringify(login.body)).to.equal(200);
      const colleague = {
        Cookie: String(login.headers['set-cookie'][0]).split(';')[0],
        'X-Xenon-CSRF': login.body.csrfToken,
      };
      const recent = async (headers: Headers) => {
        const res = await call('get', `${V1}/sessions/recent-manual`, headers);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        // The configured grace, so the dashboard can say when an unkept session goes.
        expect(res.body.graceHours).to.equal(2);
        return res.body.sessions as any[];
      };

      const live = await sessionOf('m1');
      const ended = await sessionOf('m2');
      await end(ended);
      const test = await sessionOf('m2', false);
      await end(test);

      const mine = await recent(tester);
      expect(mine.map((s) => s.id)).to.have.members([live, ended]);
      expect(mine).to.have.length(2);
      const running = mine.find((s) => s.id === live);
      expect(running).to.include({ origin: 'manual', status: 'running', purgeAt: null });
      const done = mine.find((s) => s.id === ended);
      expect(done.endedAt).to.be.a('string');
      expect(Date.parse(done.purgeAt) - Date.parse(done.endedAt)).to.equal(2 * 3_600_000);
      expect(await recent(colleague)).to.deep.equal([]);
      expect(await recent(admin)).to.deep.equal([]);
      // Nowhere in session history, the tester's own listing included.
      for (const headers of [tester, admin]) {
        const listed = await call('get', `${V1}/sessions?origin=all`, headers).expect(200);
        expect(listed.body.sessions.map((s: any) => s.id)).to.deep.equal([test]);
      }

      // Once kept it is history, not a recent manual session.
      await call('post', `${V1}/sessions/${ended}/keep`, tester, {}).expect(200);
      expect((await recent(tester)).map((s) => s.id)).to.deep.equal([live]);
      const manual = await call('get', `${V1}/sessions?origin=manual`, admin).expect(200);
      expect(manual.body.sessions.map((s: any) => [s.id, s.origin])).to.deep.equal([
        [ended, 'manual'],
      ]);
      await end(live);
    });
  });
});
