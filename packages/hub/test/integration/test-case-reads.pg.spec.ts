/**
 * Reading a build's test cases (docs/superpowers/specs/2026-12-06-test-case-results-design.md,
 * "Reading"): the counts on a build, the Tests list with its attempts and sessions, a session's
 * own test cases, and what team pools hide (ADR-0038), against a real Postgres, through the
 * services and the two routes. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { randomUUID } from 'crypto';
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { makeV1BuildRouter, parsesOwnBody } from '../../src/routers/v1-build.router';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { RunHistory } from '../../src/session/RunHistory';
import { TeamService } from '../../src/teams/TeamService';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { TestCaseQueryError, TestCaseReads } from '../../src/testcases/TestCaseReads';
import { TestCaseService, buildIdFor } from '../../src/testcases/TestCaseService';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const A = DEFAULT_ORG_ID;
const B = 'org_tc_reads_b';
/** The device the team pool of A hides from anyone off its team. */
const HIDDEN = 'pixel-hidden';
const OPEN = 'pixel-open';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

/**
 * `runs.build(A, 'plain')` and its `runs.builds(A)` entry as the code before test cases answered
 * them, for the build `plain()` seeds: a build with no test case must still read exactly so.
 */
const PLAIN_BUILD =
  '{"name":"plain","total":3,"passed":2,"failed":1,"running":0,"other":0,"overLimit":0,"status":"failed","startedAt":"2026-12-01T10:00:00.000Z","lastActivityAt":"2026-12-01T10:07:00.000Z","devices":[{"udid":"pixel","name":"pixel-name","platform":"android","total":2,"passed":1,"failed":1,"running":0,"other":0,"overLimit":0},{"udid":"iphone","name":"iphone-name","platform":"ios","total":1,"passed":1,"failed":0,"running":0,"other":0,"overLimit":0}]}';
const PLAIN_LIST_ITEM =
  '{"name":"plain","total":3,"passed":2,"failed":1,"running":0,"other":0,"overLimit":0,"status":"failed","startedAt":"2026-12-01T10:00:00.000Z","lastActivityAt":"2026-12-01T10:07:00.000Z"}';

type Link = { session: string; role?: string; from?: number; to?: number; status?: string };

(TEST_DATABASE_URL ? describe : describe.skip)('Reading test cases (real Postgres)', function () {
  this.timeout(120_000);
  let testDb: TestDb;
  let db: any;
  let runs: RunHistory;
  let reads: TestCaseReads;
  let visibility: TeamVisibility;
  /** Engineer of A on no team: HIDDEN is hidden from them. */
  let outsider: Principal;
  /** Engineer of A on the pool's team. */
  let teammate: Principal;
  let adminB: Principal;
  let as: Principal;

  async function person(orgId: string, name: string, role: Principal['role']): Promise<Principal> {
    const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
    await db.membership.create({ data: { userId: user.id, organizationId: orgId, role } });
    return {
      orgId,
      actor: { type: 'user', id: user.id },
      role,
      platformAdmin: false,
      scopes: 'all',
      via: 'key',
    };
  }

  async function ensureBuild(orgId: string, name: string): Promise<string> {
    const id = buildIdFor(orgId, name);
    await db.build.upsert({
      where: { id },
      create: { id, name, organizationId: orgId },
      update: {},
    });
    return id;
  }

  /** A finished session, started by `by`, as SessionHistory and the queue leave one. */
  async function session(
    id: string,
    o: {
      build?: string;
      by?: Principal;
      udid?: string;
      platform?: string;
      status?: string;
      minute?: number;
    } = {},
  ) {
    const by = o.by ?? teammate;
    const buildId = o.build ? await ensureBuild(by.orgId, o.build) : null;
    await db.sessionRequest.create({
      data: {
        id,
        organizationId: by.orgId,
        state: 'ENDED',
        capabilities: {},
        leaseTtlMs: 60_000,
        deadlineAt: at(600),
        createdByType: by.actor.type,
        createdById: by.actor.id,
      },
    });
    const minute = o.minute ?? 0;
    await db.session.create({
      data: {
        id,
        organizationId: by.orgId,
        buildId,
        name: id,
        status: o.status ?? 'success',
        desiredCapabilities: '{}',
        sessionCapabilities: '{}',
        nodeId: 'node-1',
        hasLiveVideo: false,
        startTime: at(minute),
        endTime: at(minute + 10),
        deviceUdid: o.udid ?? OPEN,
        deviceName: `${o.udid ?? OPEN}-name`,
        devicePlatform: o.platform ?? 'android',
        deviceVersion: '15',
      },
    });
  }

  /** One attempt, written as TestCaseService leaves one, with its links. */
  async function testCase(o: {
    build: string | null;
    org?: string;
    testId: string;
    variant?: string;
    attempt?: number;
    status: string;
    source?: 'session' | 'report';
    minute?: number;
    suite?: string;
    message?: string;
    links?: Link[];
  }): Promise<string> {
    const org = o.org ?? A;
    const id = randomUUID();
    await db.testCase.create({
      data: {
        id,
        organizationId: org,
        buildId: o.build === null ? null : await ensureBuild(org, o.build),
        suite: o.suite ?? null,
        testId: o.testId,
        variant: o.variant ?? 'android',
        attempt: o.attempt ?? 1,
        status: o.status,
        source: o.source ?? (o.links?.length ? 'session' : 'report'),
        startedAt: at(o.minute ?? 0),
        endedAt: o.status === 'running' ? null : at((o.minute ?? 0) + 1),
        durationMs: o.status === 'running' ? null : 60_000,
        failureMessage: o.message ?? null,
      },
    });
    for (const l of o.links ?? []) {
      await db.testCaseSession.create({
        data: {
          id: randomUUID(),
          organizationId: org,
          testCaseId: id,
          sessionId: l.session,
          role: l.role ?? null,
          fromAt: l.from === undefined ? null : at(l.from),
          toAt: l.to === undefined ? null : at(l.to),
          status: l.status ?? null,
        },
      });
    }
    return id;
  }

  /** The build the pre-change snapshot was taken of: three sessions, no test case. */
  async function plain() {
    const by = teammate;
    for (const [id, status, udid, platform, minute] of [
      ['plain-1', 'success', 'pixel', 'android', 0],
      ['plain-2', 'failed', 'pixel', 'android', 3],
      ['plain-3', 'success', 'iphone', 'ios', 5],
    ] as const) {
      await session(id, { build: 'plain', by, status, udid, platform, minute });
      await db.session.update({ where: { id }, data: { endTime: at(minute + 2) } });
    }
  }

  function app(principal: () => Principal) {
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      req.principal = principal();
      next();
    });
    a.use('/xenon/api/v1/builds', makeV1BuildRouter(runs, visibility, undefined, reads));
    a.use(
      '/xenon/api/v1/sessions',
      makeV1SessionRouter({} as any, undefined, undefined, undefined, {
        visibility,
        testCaseReads: reads,
      }),
    );
    return a;
  }

  const scopeOf = (p: Principal) => visibility.runScope(p);
  const ids = (page: { tests: Array<{ testCase: string }> }) => page.tests.map((t) => t.testCase);

  before(async () => {
    testDb = createTestDb('test_case_reads');
    db = testDb.db;
    runs = new RunHistory(db);
    reads = new TestCaseReads(db);
    visibility = new TeamVisibility(db);
    await db.organization.upsert({
      where: { id: B },
      create: { id: B, name: 'B', slug: 'tc-reads-b' },
      update: {},
    });
    outsider = await person(A, 'outsider', 'engineer');
    teammate = await person(A, 'teammate', 'engineer');
    adminB = await person(B, 'admin-b', 'org_admin');
    for (const udid of [HIDDEN, OPEN]) {
      await db.device.create({
        data: {
          udid,
          host: 'mac-1',
          nodeId: 'node-1',
          name: udid,
          platform: 'android',
          sdk: '15',
          organizationId: A,
        },
      });
    }
    const team = await new TeamService(db).create(A, {
      name: 'payments',
      members: [{ type: 'user', id: teammate.actor.id }],
    });
    await new DeviceSetService(db).create(A, 'pool', {
      name: 'pay-pool',
      devices: [HIDDEN],
      members: [{ type: 'team', id: team.id }],
    });
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    as = teammate;
    await db.testCaseSession.deleteMany();
    await db.testCase.deleteMany();
    await db.testReport.deleteMany();
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.build.deleteMany();
  });

  /** A build of every verdict, on sessions, with its CI information. */
  async function mixed() {
    await session('s-android', { build: 'mixed', minute: 0 });
    await session('s-ios', { build: 'mixed', platform: 'ios', minute: 0 });
    await testCase({
      build: 'mixed',
      testId: 'Login#accepts',
      status: 'passed',
      links: [{ session: 's-android' }],
    });
    // Failed, then passed on a retry: flaky, counted passed.
    await testCase({
      build: 'mixed',
      testId: 'Login#retried',
      status: 'failed',
      message: 'first try',
      links: [{ session: 's-android', from: 1, to: 2, status: 'failed' }],
    });
    await testCase({
      build: 'mixed',
      testId: 'Login#retried',
      attempt: 2,
      status: 'passed',
      minute: 3,
      links: [{ session: 's-android', from: 3, to: 4, status: 'passed' }],
    });
    // Failed on Android, passed on iOS: two results, not flaky.
    await testCase({
      build: 'mixed',
      testId: 'Login#platforms',
      status: 'failed',
      links: [{ session: 's-android', from: 5, to: 6, status: 'failed' }],
    });
    await testCase({
      build: 'mixed',
      testId: 'Login#platforms',
      variant: 'ios',
      status: 'passed',
      links: [{ session: 's-ios', from: 5, to: 6, status: 'passed' }],
    });
    await testCase({ build: 'mixed', testId: 'Login#skips', status: 'skipped' });
    await testCase({
      build: 'mixed',
      testId: 'Login#queued',
      status: 'not_run',
      source: 'session',
    });
    await testCase({
      build: 'mixed',
      testId: 'Login#silent',
      status: 'unknown',
      links: [{ session: 's-android', from: 7, to: 8 }],
    });
    await testCase({
      build: 'mixed',
      testId: 'Login#live',
      status: 'running',
      links: [{ session: 's-ios', from: 9 }],
    });
    await db.build.update({
      where: { id: buildIdFor(A, 'mixed') },
      data: {
        commitSha: 'abc1234',
        branch: 'main',
        pullRequest: 42,
        repository: 'acme/app',
        runUrl: 'https://ci.example.com/run/1',
        ciProvider: 'github',
      },
    });
  }

  const MIXED_COUNTS = {
    total: 8,
    passed: 3,
    failed: 1,
    skipped: 1,
    notRun: 1,
    running: 1,
    unknown: 1,
    flaky: 1,
  };
  const MIXED_INFO = {
    commit: 'abc1234',
    branch: 'main',
    pullRequest: 42,
    repository: 'acme/app',
    runUrl: 'https://ci.example.com/run/1',
    provider: 'github',
  };

  describe('the build summary', () => {
    it('counts each test and variant by its newest attempt, on by-name and the list', async () => {
      await mixed();
      const one = await runs.build(A, 'mixed');
      expect(one!.tests).to.deep.equal(MIXED_COUNTS);
      expect(one!.info).to.deep.equal(MIXED_INFO);
      expect(one!.total).to.equal(2);
      // Its sessions all ended, so a test left running does not hold it; a failed one fails it.
      expect(one!.status).to.equal('failed');

      const [listed] = (await runs.builds(A)).builds;
      expect(listed.name).to.equal('mixed');
      expect(listed.tests).to.deep.equal(MIXED_COUNTS);
      expect(listed.info).to.deep.equal(MIXED_INFO);
    });

    it('reads a build with no test case exactly as before, with info and tests null', async () => {
      await plain();
      const one: any = await runs.build(A, 'plain');
      expect(one.info).to.equal(null);
      expect(one.tests).to.equal(null);
      const { info: _i, tests: _t, ...rest } = one;
      expect(JSON.stringify(rest)).to.equal(PLAIN_BUILD);
      // The two new keys come after everything that was there.
      expect(Object.keys(one).slice(-2)).to.deep.equal(['info', 'tests']);

      const [item]: any[] = (await runs.builds(A)).builds;
      expect(item.info).to.equal(null);
      expect(item.tests).to.equal(null);
      const { info: _li, tests: _lt, ...listRest } = item;
      expect(JSON.stringify(listRest)).to.equal(PLAIN_LIST_ITEM);
    });

    it('finds a build that has only a report, and lists its tests', async () => {
      const service = new TestCaseService({ db });
      await service.report(teammate, 'report-only', {
        format: 'json',
        sha256: 'a'.repeat(64),
        variant: null,
        tests: [
          {
            testCase: 'Api#ok',
            suite: 'Api',
            status: 'passed',
            startedAt: null,
            durationMs: 5,
            message: null,
          },
          {
            testCase: 'Api#broken',
            suite: 'Api',
            status: 'failed',
            startedAt: null,
            durationMs: 7,
            message: 'boom',
          },
        ],
      });
      await service.setBuildInfo(teammate, 'report-only', { branch: 'release' });

      for (const p of [teammate, outsider]) {
        const build = await runs.build(A, 'report-only', await scopeOf(p));
        // No session, so no session counts; its verdict is its tests' (one failed).
        expect(build).to.include({ name: 'report-only', total: 0, status: 'failed' });
        expect(build!.devices).to.deep.equal([]);
        expect(build!.info).to.deep.equal({ branch: 'release' });
        expect(build!.tests).to.include({ total: 2, passed: 1, failed: 1 });
        expect(Date.parse(build!.startedAt)).to.not.be.NaN;
        expect(Date.parse(build!.lastActivityAt)).to.not.be.NaN;
      }
      const page = await reads.forBuild(A, 'report-only', { scope: null });
      expect(ids(page)).to.deep.equal(['Api#broken', 'Api#ok']);
      expect(page.tests[0].variants[0].attempts[0]).to.include({
        status: 'failed',
        source: 'report',
        message: 'boom',
        durationMs: 7,
      });
      expect(page.tests[0].variants[0].attempts[0].sessions).to.deep.equal([]);
      // Another organisation has no such build.
      expect(await runs.build(B, 'report-only')).to.equal(null);
    });

    it('finds nothing for a build row with no session, test case or information', async () => {
      await ensureBuild(A, 'empty');
      expect(await runs.build(A, 'empty')).to.equal(null);
    });

    /**
     * `plain` (sessions, newest started at minute 5), `report-only` (a report's test started at
     * minute 30, no session) and `info-only` (build information alone: keyed by its creation,
     * now, after both).
     */
    async function threeKinds() {
      await plain();
      const service = new TestCaseService({ db });
      await service.report(teammate, 'report-only', {
        format: 'json',
        sha256: 'b'.repeat(64),
        variant: null,
        tests: [
          {
            testCase: 'Api#ok',
            suite: 'Api',
            status: 'passed',
            startedAt: at(30),
            durationMs: 5,
            message: null,
          },
        ],
      });
      await service.setBuildInfo(teammate, 'info-only', { branch: 'release' });
    }

    it('lists a build that has only a report or information, with no sessions, as by-name reads it', async () => {
      await threeKinds();
      const { builds } = await runs.builds(A, { scope: await scopeOf(outsider) });
      expect(builds.map((b) => b.name)).to.deep.equal(['info-only', 'report-only', 'plain']);
      const { devices: _d, ...one } = (await runs.build(A, 'report-only'))!;
      expect(builds[1]).to.deep.equal(one);
      expect(builds[1]).to.include({ total: 0, status: 'passed' });
      expect(builds[0].info).to.deep.equal({ branch: 'release' });
      expect(builds[0].tests).to.equal(null);
      expect((await runs.builds(B)).builds.map((b) => b.name)).to.not.include('report-only');
    });

    it('keeps out a build whose sessions are all hidden, whatever its reports say, and an empty row', async () => {
      await session('only-hidden', { build: 'secret', udid: HIDDEN, minute: 0 });
      await testCase({ build: 'secret', testId: 'S#reported', status: 'passed' });
      await ensureBuild(A, 'empty');
      const names = async (p: Principal) =>
        (await runs.builds(A, { scope: await scopeOf(p) })).builds.map((b) => b.name);
      const seen = await names(outsider);
      expect(seen).to.not.include('secret');
      expect(seen).to.not.include('empty');
      expect((await names(teammate)).filter((n) => n === 'secret')).to.have.length(1);
    });

    it('pages and filters session-less builds and the others by one key', async () => {
      await threeKinds();
      const seen: string[] = [];
      let cursor: { before?: Date; beforeName?: string } = {};
      for (let i = 0; i < 4; i++) {
        const page = await runs.builds(A, { limit: 1, ...cursor });
        seen.push(...page.builds.map((b) => b.name));
        if (!page.nextBefore) break;
        cursor = { before: new Date(page.nextBefore), beforeName: page.nextBeforeName! };
      }
      expect(seen).to.deep.equal(['info-only', 'report-only', 'plain']);
      expect((await runs.builds(A, { q: 'report' })).builds.map((b) => b.name)).to.deep.equal([
        'report-only',
      ]);
      expect((await runs.builds(A, { since: at(31) })).builds.map((b) => b.name)).to.deep.equal([
        'info-only',
      ]);
    });
  });

  describe('the Tests list', () => {
    it('puts failed first, then no verdict and not run, then by test id, and pages with a cursor', async () => {
      const verdicts = ['passed', 'failed', 'unknown', 'not_run', 'skipped', 'running'];
      for (let i = 0; i < 60; i++) {
        await testCase({
          build: 'big',
          testId: `Suite#t${String(i).padStart(2, '0')}`,
          status: verdicts[i % verdicts.length],
        });
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await reads.forBuild(A, 'big', { limit: 25, cursor, scope: null });
        expect(page.tests.length).to.be.at.most(25);
        seen.push(...ids(page));
        cursor = page.next ?? undefined;
        pages++;
      } while (cursor);
      expect(pages).to.equal(3);

      const rank = (i: number) => {
        const v = verdicts[i % verdicts.length];
        return v === 'failed' ? 0 : v === 'unknown' || v === 'not_run' ? 1 : 2;
      };
      const expected = Array.from({ length: 60 }, (_, i) => i)
        .sort((x, y) => rank(x) - rank(y) || x - y)
        .map((i) => `Suite#t${String(i).padStart(2, '0')}`);
      expect(seen).to.deep.equal(expected);

      // 50 by default, never more than 200.
      expect((await reads.forBuild(A, 'big', { scope: null })).tests).to.have.length(50);
      for (const limit of [Number.NaN, Number.POSITIVE_INFINITY]) {
        expect((await reads.forBuild(A, 'big', { limit, scope: null })).tests).to.have.length(50);
      }
      const all = await reads.forBuild(A, 'big', { limit: 500, scope: null });
      expect(all.tests).to.have.length(60);
      expect(all.next).to.equal(null);
    });

    it('refuses a cursor it did not give', async () => {
      await testCase({ build: 'big', testId: 'Suite#a', status: 'passed' });
      const bad = [
        'not base64 at all!',
        Buffer.from('{"r":"x"}').toString('base64url'),
        Buffer.from('[1,2]').toString('base64url'),
        Buffer.from('{"r":7,"t":"a"}').toString('base64url'),
      ];
      for (const cursor of bad) {
        let caught: unknown;
        try {
          await reads.forBuild(A, 'big', { cursor, scope: null });
        } catch (err) {
          caught = err;
        }
        expect(caught, cursor).to.be.instanceOf(TestCaseQueryError);
      }
    });

    it('narrows to a verdict and to text in the test id', async () => {
      await mixed();
      const failed = await reads.forBuild(A, 'mixed', { status: 'failed', scope: null });
      expect(ids(failed)).to.deep.equal(['Login#platforms']);
      // The row keeps both variants: the one that failed and the one that passed.
      expect(failed.tests[0].variants.map((v) => [v.variant, v.status])).to.deep.equal([
        ['android', 'failed'],
        ['ios', 'passed'],
      ]);

      expect(ids(await reads.forBuild(A, 'mixed', { q: 'RETRI', scope: null }))).to.deep.equal([
        'Login#retried',
      ]);
      // LIKE's own characters are literal.
      expect(ids(await reads.forBuild(A, 'mixed', { q: 'Login%', scope: null }))).to.deep.equal([]);
      expect(ids(await reads.forBuild(A, 'mixed', { q: '_', scope: null }))).to.deep.equal([]);
    });

    it('marks flaky a test that failed then passed, not one that failed on Android and passed on iOS', async () => {
      await mixed();
      const page = await reads.forBuild(A, 'mixed', { scope: null });
      const row = (id: string) => page.tests.find((t) => t.testCase === id)!;

      const retried = row('Login#retried').variants;
      expect(retried).to.have.length(1);
      expect(retried[0]).to.include({ variant: 'android', status: 'passed', flaky: true });
      expect(retried[0].attempts.map((a) => [a.attempt, a.status, a.message])).to.deep.equal([
        [1, 'failed', 'first try'],
        [2, 'passed', null],
      ]);

      const platforms = row('Login#platforms').variants;
      expect(platforms.map((v) => [v.variant, v.status, v.flaky])).to.deep.equal([
        ['android', 'failed', false],
        ['ios', 'passed', false],
      ]);
    });

    it('marks flaky any failure followed later by a pass, whatever the newest attempt says', async () => {
      const attempts = async (testId: string, statuses: string[], variant = 'android') => {
        for (const [i, status] of statuses.entries()) {
          await testCase({ build: 'flaky', testId, variant, attempt: i + 1, status, minute: i });
        }
      };
      await attempts('F#failPassFail', ['failed', 'passed', 'failed']);
      await attempts('F#failPassSkipped', ['failed', 'passed', 'skipped']);
      await attempts('F#passFail', ['passed', 'failed']);
      await attempts('F#failFail', ['failed', 'failed']);
      // A failure on Android and a pass on iOS are two variants, not a retry.
      await attempts('F#platforms', ['failed']);
      await attempts('F#platforms', ['passed'], 'ios');

      const page = await reads.forBuild(A, 'flaky', { scope: null });
      const verdicts = page.tests.flatMap((t) =>
        t.variants.map((v) => [t.testCase, v.variant, v.status, v.flaky]),
      );
      expect(verdicts).to.deep.equal([
        ['F#failFail', 'android', 'failed', false],
        ['F#failPassFail', 'android', 'failed', true],
        ['F#passFail', 'android', 'failed', false],
        ['F#platforms', 'android', 'failed', false],
        ['F#platforms', 'ios', 'passed', false],
        ['F#failPassSkipped', 'android', 'skipped', true],
      ]);
      expect((await runs.build(A, 'flaky'))!.tests).to.deep.equal({
        total: 6,
        passed: 1,
        failed: 4,
        skipped: 1,
        notRun: 0,
        running: 0,
        unknown: 0,
        flaky: 2,
      });
    });

    it('counts thousands of test cases quickly on by-name and a page of builds', async function () {
      this.timeout(120_000);
      // 50 builds of 80 tests with 2 attempts each (8000 cases), and one build of 6000 tests
      // with 3 attempts each (18000 cases): written in bulk.
      await db.$executeRawUnsafe(
        `INSERT INTO "Build" (id, name, organization_id, "updatedAt")
         SELECT 'build:perf-' || b, 'perf-' || b, $1, now() FROM generate_series(0, 50) b`,
        A,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO "Session" (id, organization_id, build_id, status, desired_capabilities,
                                session_capabilities, node_id, has_live_video, "startTime",
                                "endTime", device_udid, device_name, device_platform,
                                device_version, origin, "updatedAt")
         SELECT 'perf-s-' || b, $1, 'build:perf-' || b, 'success', '{}', '{}', 'node-1', false,
                now() - b * interval '1 minute', now(), 'pixel', 'Pixel', 'android', '15', 'test',
                now()
           FROM generate_series(0, 50) b`,
        A,
      );
      const bulk = (build: string, tests: number, attempts: number) =>
        db.$executeRawUnsafe(
          `INSERT INTO test_cases (id, organization_id, build_id, test_id, variant, attempt,
                                   status, source, started_at)
           SELECT gen_random_uuid()::text, $1, $2, 'T#' || t, 'android', a,
                  CASE WHEN a = $4 THEN 'passed' ELSE 'failed' END, 'report', now()
             FROM generate_series(1, $3::int) t, generate_series(1, $4::int) a`,
          A,
          build,
          tests,
          attempts,
        );
      for (let b = 1; b <= 50; b++) await bulk(`build:perf-${b}`, 80, 2);
      await bulk('build:perf-0', 6000, 3);

      let started = Date.now();
      const one = await runs.build(A, 'perf-0');
      const byName = Date.now() - started;
      expect(one!.tests).to.include({ total: 6000, passed: 6000, flaky: 6000 });

      started = Date.now();
      const page = await runs.builds(A, { limit: 50 });
      const list = Date.now() - started;
      expect(page.builds).to.have.length(50);
      expect(page.builds.find((b) => b.name === 'perf-1')!.tests).to.include({
        total: 80,
        flaky: 80,
      });

      started = Date.now();
      const tests = await reads.forBuild(A, 'perf-0', { limit: 200, scope: null });
      const listTests = Date.now() - started;
      expect(tests.tests).to.have.length(200);

      // Loose bounds: a quadratic count took 13 s and 29 s here.
      console.log(`      by-name ${byName} ms, builds page ${list} ms, test list ${listTests} ms`);
      expect(byName).to.be.below(3_000);
      expect(list).to.be.below(3_000);
      expect(listTests).to.be.below(3_000);
    });

    it('reads a variant by its newest attempt, also when the report numbered it against time', async () => {
      await testCase({ build: 'inv', testId: 'T#x', attempt: 1, status: 'passed', minute: 5 });
      await testCase({ build: 'inv', testId: 'T#x', attempt: 2, status: 'failed', minute: 0 });
      const page = await reads.forBuild(A, 'inv', { scope: null });
      expect(page.tests[0].variants[0]).to.include({ status: 'failed', flaky: false });
      expect((await runs.build(A, 'inv'))!.tests).to.include({ failed: 1, passed: 0 });
    });

    it('gives a test of two phones both its sessions, each with its role and device', async () => {
      await session('sender', { build: 'chat', udid: 'pixel-a', minute: 0 });
      await session('receiver', { build: 'chat', udid: 'pixel-b', minute: 0 });
      await testCase({
        build: 'chat',
        testId: 'Chat#sends',
        status: 'passed',
        links: [
          { session: 'sender', role: 'sender' },
          { session: 'receiver', role: 'receiver', from: 1, to: 3, status: 'passed' },
        ],
      });
      const page = await reads.forBuild(A, 'chat', { scope: null });
      const sessions = page.tests[0].variants[0].attempts[0].sessions;
      expect(sessions).to.deep.equal([
        {
          sessionId: 'sender',
          role: 'sender',
          device: { name: 'pixel-a-name', platform: 'android' },
          from: null,
          to: null,
          status: 'passed',
        },
        {
          sessionId: 'receiver',
          role: 'receiver',
          device: { name: 'pixel-b-name', platform: 'android' },
          from: at(1).toISOString(),
          to: at(3).toISOString(),
          status: 'passed',
        },
      ]);
    });

    it("never reads another organisation's test cases", async () => {
      await testCase({ build: 'shared', org: B, testId: 'B#only', status: 'failed' });
      await testCase({ build: 'shared', testId: 'A#only', status: 'passed' });
      expect(ids(await reads.forBuild(A, 'shared', { scope: null }))).to.deep.equal(['A#only']);
      expect(ids(await reads.forBuild(B, 'shared', { scope: null }))).to.deep.equal(['B#only']);
      expect((await runs.build(A, 'shared'))!.tests).to.include({ total: 1, failed: 0 });
    });
  });

  describe('team pools', () => {
    /**
     * `pooled`: one session the outsider may see (on OPEN) and two on HIDDEN by a teammate. A test
     * that used a hidden and a visible phone, a test made only of hidden sessions, and a test only
     * a report named.
     */
    async function pooled() {
      await session('visible', { build: 'pooled', udid: OPEN, minute: 0 });
      await session('hidden-1', { build: 'pooled', udid: HIDDEN, minute: 0 });
      await session('hidden-2', { build: 'pooled', udid: HIDDEN, status: 'failed', minute: 1 });
      await testCase({
        build: 'pooled',
        testId: 'Pay#both',
        status: 'passed',
        links: [
          { session: 'visible', role: 'payer' },
          { session: 'hidden-1', role: 'payee' },
        ],
      });
      await testCase({
        build: 'pooled',
        testId: 'Pay#secret',
        status: 'failed',
        links: [{ session: 'hidden-2' }],
      });
      await testCase({ build: 'pooled', testId: 'Pay#reported', status: 'skipped' });
    }

    it('leaves out a hidden session and a test made only of hidden sessions, keeps a report-only test', async () => {
      await pooled();
      const scope = await scopeOf(outsider);
      expect(scope).to.not.equal(null);

      const page = await reads.forBuild(A, 'pooled', { scope });
      expect(ids(page)).to.deep.equal(['Pay#both', 'Pay#reported']);
      const both = page.tests[0].variants[0].attempts[0].sessions;
      expect(both.map((s) => s.sessionId)).to.deep.equal(['visible']);
      expect(ids(await reads.forBuild(A, 'pooled', { status: 'failed', scope }))).to.deep.equal([]);

      const build = await runs.build(A, 'pooled', scope);
      expect(build!.tests).to.deep.equal({
        total: 2,
        passed: 1,
        failed: 0,
        skipped: 1,
        notRun: 0,
        running: 0,
        unknown: 0,
        flaky: 0,
      });
      const [listed] = (await runs.builds(A, { scope })).builds;
      expect(listed.tests).to.deep.equal(build!.tests);

      // The team sees it all.
      const all = await reads.forBuild(A, 'pooled', { scope: await scopeOf(teammate) });
      expect(ids(all)).to.deep.equal(['Pay#secret', 'Pay#both', 'Pay#reported']);
      // Two whole-session links of sessions that started together: by session id.
      expect(all.tests[1].variants[0].attempts[0].sessions.map((s) => s.sessionId)).to.deep.equal([
        'hidden-1',
        'visible',
      ]);
      expect((await runs.build(A, 'pooled', await scopeOf(teammate)))!.tests).to.include({
        total: 3,
        failed: 1,
      });
    });

    it('answers a build whose sessions are all hidden as missing, whatever its reports say', async () => {
      await session('only-hidden', { build: 'secret', udid: HIDDEN, minute: 0 });
      await testCase({ build: 'secret', testId: 'S#reported', status: 'passed' });
      await db.build.update({
        where: { id: buildIdFor(A, 'secret') },
        data: { branch: 'main' },
      });
      expect(await runs.build(A, 'secret', await scopeOf(outsider))).to.equal(null);
      as = outsider;
      await request(app(() => as))
        .get('/xenon/api/v1/builds/test-cases?name=secret')
        .expect(404);
    });
  });

  describe('writing to a build the caller may not see', () => {
    /** The build routes with reports, as the Hub mounts them: reports read their own body. */
    function writer(principal: () => Principal) {
      const a = express();
      const json = express.json();
      a.use((req, res, next) => (parsesOwnBody(req.path) ? next() : json(req, res, next)));
      a.use((req, _res, next) => {
        req.principal = principal();
        next();
      });
      a.use(
        '/xenon/api/v1/builds',
        makeV1BuildRouter(runs, visibility, { testCases: new TestCaseService({ db }) }, reads),
      );
      return a;
    }
    const report = JSON.stringify({ tests: [{ testCase: 'S#reported', status: 'failed' }] });
    const post = (a: express.Express, name: string) =>
      request(a)
        .post(`/xenon/api/v1/builds/test-results?name=${name}`)
        .set('Content-Type', 'application/json')
        .send(report);
    const put = (a: express.Express, name: string) =>
      request(a).put(`/xenon/api/v1/builds/info?name=${name}`).send({ branch: 'leak' });

    it('answers a report and build information to a build whose sessions are all hidden as 404', async () => {
      await session('only-hidden', { build: 'secret', udid: HIDDEN, minute: 0 });
      as = outsider;
      const a = writer(() => as);
      await post(a, 'secret').expect(404, { error: 'unknown build' });
      await put(a, 'secret').expect(404, { error: 'unknown build' });
      expect(await db.testCase.count()).to.equal(0);
      expect(await db.testReport.count()).to.equal(0);
      const build = await db.build.findUnique({ where: { id: buildIdFor(A, 'secret') } });
      expect(build.branch).to.equal(null);

      as = teammate;
      await post(a, 'secret').expect(200);
      await put(a, 'secret').expect(200);
      expect(await db.testCase.count()).to.equal(1);
    });

    it('lets anyone write to a new build, one with no session, or one with a session they see', async () => {
      await testCase({ build: 'report-only', testId: 'R#x', status: 'passed' });
      await session('seen', { build: 'mixed-vis', udid: OPEN, minute: 0 });
      await session('unseen', { build: 'mixed-vis', udid: HIDDEN, minute: 0 });
      as = outsider;
      const a = writer(() => as);
      for (const name of ['brand-new', 'report-only', 'mixed-vis']) {
        await post(a, name).expect(200);
        await put(a, name).expect(200);
      }
    });
  });

  describe("a session's test cases", () => {
    it('lists the tests a session served in the order their windows began', async () => {
      await session('runner', { build: 'serial', minute: 0 });
      await testCase({
        build: 'serial',
        testId: 'S#second',
        status: 'failed',
        message: 'Buy now button missing',
        minute: 4,
        links: [{ session: 'runner', from: 4, to: 6, status: 'failed' }],
      });
      await testCase({
        build: 'serial',
        testId: 'S#first',
        status: 'passed',
        suite: 'S',
        minute: 1,
        links: [{ session: 'runner', from: 1, to: 3, status: 'passed' }],
      });
      await testCase({
        build: 'serial',
        testId: 'S#third',
        status: 'running',
        minute: 7,
        links: [{ session: 'runner', from: 7 }],
      });
      const out = await reads.forSession(A, 'runner', null);
      expect(out!.map((t) => [t.testCase, t.status, t.from, t.to])).to.deep.equal([
        ['S#first', 'passed', at(1).toISOString(), at(3).toISOString()],
        ['S#second', 'failed', at(4).toISOString(), at(6).toISOString()],
        ['S#third', 'running', at(7).toISOString(), null],
      ]);
      expect(out![0]).to.include({ suite: 'S', variant: 'android', attempt: 1, message: null });
      // The test's own failure text, as the build's Tests tab shows it to the same readers.
      expect(out![1].message).to.equal('Buy now button missing');
      // Each window's own verdict, apart from the test case's: none while it runs.
      expect(out!.map((t) => t.windowStatus)).to.deep.equal(['passed', 'failed', null]);
      expect(out![0].testCaseId).to.be.a('string');
      expect(await reads.forSession(B, 'runner', null)).to.equal(null);
    });
  });

  describe('over REST', () => {
    it("lists a build's test cases and pages them", async () => {
      await mixed();
      const a = app(() => as);
      const first = await request(a)
        .get('/xenon/api/v1/builds/test-cases?name=mixed&limit=2')
        .expect(200);
      expect(first.body.tests.map((t: any) => t.testCase)).to.deep.equal([
        'Login#platforms',
        'Login#queued',
      ]);
      const next = await request(a)
        .get(
          `/xenon/api/v1/builds/test-cases?name=mixed&limit=2&cursor=${encodeURIComponent(first.body.next)}`,
        )
        .expect(200);
      expect(next.body.tests.map((t: any) => t.testCase)).to.deep.equal([
        'Login#silent',
        'Login#accepts',
      ]);
      const failed = await request(a)
        .get('/xenon/api/v1/builds/test-cases?name=mixed&status=failed')
        .expect(200);
      expect(failed.body.tests).to.have.length(1);
      const byName = await request(a).get('/xenon/api/v1/builds/by-name?name=mixed').expect(200);
      expect(byName.body.tests).to.deep.equal(MIXED_COUNTS);
      expect(byName.body.info).to.deep.equal(MIXED_INFO);
    });

    it('refuses what it cannot read, and answers unknown builds and sessions as 404', async () => {
      await mixed();
      const a = app(() => as);
      const q = (s: string) => request(a).get(`/xenon/api/v1/builds/test-cases?${s}`);
      await q('').expect(400);
      await q('name=mixed&status=green').expect(400);
      await q('name=mixed&status=failed&status=passed').expect(400);
      await q(`name=mixed&q=${'x'.repeat(101)}`).expect(400);
      await q('name=mixed&limit=0').expect(400);
      await q('name=mixed&limit=two').expect(400);
      await q('name=mixed&cursor=nope').expect(400);
      // A NUL no text column can hold: refused, never a database error.
      await q('name=mixed&q=%00').expect(400);
      await request(a).get('/xenon/api/v1/builds/by-name?name=a%00b').expect(400);
      const nulCursor = Buffer.from(JSON.stringify({ r: 0, t: 'a\u0000' })).toString('base64url');
      await q(`name=mixed&cursor=${nulCursor}`).expect(400);
      await q(`name=mixed&q=${'x'.repeat(100)}`).expect(200);
      await q('name=nope').expect(404);
      as = adminB;
      await q('name=mixed').expect(404);
      await request(a).get('/xenon/api/v1/sessions/s-android/test-cases').expect(404);
      as = teammate;
      const own = await request(a).get('/xenon/api/v1/sessions/s-android/test-cases').expect(200);
      expect(own.body.testCases.map((t: any) => t.testCase)).to.deep.equal([
        'Login#accepts',
        'Login#retried',
        'Login#retried',
        'Login#platforms',
        'Login#silent',
      ]);
    });

    it('answers a session on a hidden device as 404, as its route family does', async () => {
      await session('hidden-run', { build: 'pooled', udid: HIDDEN, minute: 0 });
      await testCase({
        build: 'pooled',
        testId: 'Pay#x',
        status: 'passed',
        links: [{ session: 'hidden-run' }],
      });
      as = outsider;
      await request(app(() => as))
        .get('/xenon/api/v1/sessions/hidden-run/test-cases')
        .expect(404);
      as = teammate;
      await request(app(() => as))
        .get('/xenon/api/v1/sessions/hidden-run/test-cases')
        .expect(200);
    });
  });
});
