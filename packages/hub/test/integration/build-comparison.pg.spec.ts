/**
 * `GET /xenon/api/v1/builds/comparison` (docs/adr/0064), and the change detection it shares with
 * `GET /builds/test-cases`, over HTTP against a real Postgres. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { makeV1BuildRouter } from '../../src/routers/v1-build.router';
import { RunHistory } from '../../src/session/RunHistory';
import { TeamService } from '../../src/teams/TeamService';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import type { BuildComparison } from '../../src/testcases/comparison';
import { TestCaseReads, VERDICTS } from '../../src/testcases/TestCaseReads';
import { TestInsights } from '../../src/testcases/TestInsights';
import { buildIdFor } from '../../src/testcases/TestCaseService';
import {
  BASELINE,
  CURRENT,
  ComparisonFixture,
  PAIRS,
  TEAM_BASELINE,
  TEAM_CURRENT,
} from '../support/comparisonFixture';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const A = DEFAULT_ORG_ID;
const B = 'org_build_comparison_b';
const HIDDEN = 'phone-payments';
const OPEN = 'phone-open';

(TEST_DATABASE_URL ? describe : describe.skip)('Comparing two builds (real Postgres)', function () {
  this.timeout(120_000);
  let testDb: TestDb;
  let db: any;
  let fixture: ComparisonFixture;
  let visibility: TeamVisibility;
  let server: http.Server;
  let base: string;
  let as: Principal;
  /** What the route reads with; a test may put another in its place. */
  let insights: TestInsights;

  let admin: Principal;
  let viewer: Principal;
  let creator: Principal;
  let teammate: Principal;
  let searchKey: Principal;
  let adminB: Principal;

  async function person(orgId: string, name: string, role: Principal['role']) {
    const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
    await db.membership.create({ data: { userId: user.id, organizationId: orgId, role } });
    return {
      orgId,
      actor: { type: 'user', id: user.id },
      role,
      platformAdmin: false,
      scopes: 'all',
      via: 'key',
    } as Principal;
  }

  before(async () => {
    testDb = createTestDb('build_comparison');
    db = testDb.db;
    visibility = new TeamVisibility(db);
    fixture = new ComparisonFixture(db);
    await db.organization.create({ data: { id: B, name: 'B', slug: 'build-comparison-b' } });
    admin = await person(A, 'admin', 'org_admin');
    viewer = await person(A, 'viewer', 'viewer');
    creator = await person(A, 'creator', 'engineer');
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
    const teams = new TeamService(db);
    const members = [{ type: 'user' as const, id: teammate.actor.id }];
    const payments = await teams.create(A, { name: 'payments', members });
    const search = await teams.create(A, { name: 'search', members });
    await new DeviceSetService(db).create(A, 'pool', {
      name: 'payments-phones',
      devices: [HIDDEN],
      members: [{ type: 'team', id: payments.id }],
    });
    searchKey = { ...teammate, teamId: search.id };

    const app = express();
    app.use((req, _res, next) => {
      req.principal = as;
      next();
    });
    app.use(
      '/xenon/api/v1/builds',
      makeV1BuildRouter(new RunHistory(db), visibility, undefined, new TestCaseReads(db), {
        compare: (orgId, query) => insights.compare(orgId, query),
      }),
    );
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    as = admin;
    insights = new TestInsights(db);
    await db.testCaseSession.deleteMany();
    await db.testCase.deleteMany();
    await db.testReport.deleteMany();
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.build.deleteMany();
  });

  type Query = Record<string, string> | URLSearchParams;
  const get = async (path: string, query: Query) => {
    const res = await fetch(`${base}/xenon/api/v1/builds${path}?${new URLSearchParams(query)}`);
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const PAIR = { name: CURRENT, baseline: BASELINE };
  const compare = async (query: Record<string, string> = {}): Promise<BuildComparison> => {
    const res = await get('/comparison', { ...PAIR, ...query });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    return res.body;
  };
  const refusal = async (query: Query) => {
    const { status, body } = await get('/comparison', query);
    return [status, body.error];
  };
  const changesOf = (c: BuildComparison) =>
    Object.fromEntries(c.rows.map((r) => [`${r.testCase} · ${r.variant}`, r.change]));

  type Test = [testCase: string, status: string, variant?: string];
  /** A build's tests as a report leaves them, in any status and by any name. */
  async function buildWith(name: string, tests: Test[], o: { repository?: string } = {}) {
    const build = await db.build.upsert({
      where: { id: buildIdFor(A, name) },
      create: { id: buildIdFor(A, name), organizationId: A, name, branch: 'main', ...o },
      update: {},
    });
    await db.testCase.createMany({
      data: tests.map(([testId, status, variant = '']) => ({
        organizationId: A,
        buildId: build.id,
        testId,
        variant,
        status,
        attempt: 1,
        source: 'report',
        startedAt: new Date(),
      })),
    });
    return build.id as string;
  }
  const setStatus = (testId: string, status: string) =>
    db.testCase.updateMany({
      where: { buildId: buildIdFor(A, CURRENT), testId },
      data: { status },
    });

  describe('the worked example', () => {
    beforeEach(() => fixture.seedWorkedExample(teammate));

    it('gives every key once with its change, what needs attention first', async () => {
      for (const who of [admin, viewer, creator, teammate, searchKey]) {
        as = who;
        const c = await compare();
        expect(
          c.rows.map((r) => [
            r.testCase,
            r.variant,
            r.change,
            r.before?.status ?? null,
            r.after?.status ?? null,
          ]),
        ).to.deep.equal(
          [
            'new_failure',
            'added',
            'still_failing',
            'incomparable',
            'not_observed',
            'recovered',
            'still_passing',
          ].map((change) => {
            const p = PAIRS.find((x) => x.change === change)!;
            return [p.testCase, p.variant, change, p.before, p.after];
          }),
        );
        expect(c.next).to.equal(null);
      }
    });

    it('answers totals that add up, their parts, and pass rates over matched keys only', async () => {
      const c = await compare();
      expect(c.keys).to.equal(7);
      expect(c.matching).to.equal(7);
      expect(c.changes).to.deep.equal({
        newFailure: 1,
        stillFailing: 1,
        recovered: 1,
        stillPassing: 1,
        added: 1,
        notObserved: 1,
        incomparable: 1,
      });
      expect(c.subcounts).to.deep.equal({
        addedFailed: 1,
        newlySkipped: 1,
        newlyNotRun: 0,
        otherIncomparable: 0,
      });
      expect(c.current.tests!.total).to.equal(6);
      expect(c.current.passRate).to.equal(2 / 5);
      expect(c.baseline.passRate).to.equal(4 / 6);
      // One test newly fails and another recovers: no change, and the list still says which.
      expect(c.matched).to.deep.equal({
        keys: 4,
        baselinePassed: 2,
        currentPassed: 2,
        baselinePassRate: 0.5,
        currentPassRate: 0.5,
        passRateChange: 0,
      });
    });

    it('names both builds, their source and each verdict’s attempt', async () => {
      const c = await compare();
      expect([c.baseline.name, c.current.name]).to.deep.equal([BASELINE, CURRENT]);
      expect([c.baseline.info!.commit, c.current.info!.commit]).to.deep.equal([
        'aaaaaaa',
        'bbbbbbb',
      ]);
      expect(c.warnings).to.deep.equal([]);
      expect(Math.abs(Date.parse(c.observedAt) - Date.now())).to.be.lessThan(60_000);
      const signIn = c.rows.find((r) => r.testCase === 'Shop#signIn')!;
      expect(signIn.before).to.include({ attempt: 1, flaky: false });
      expect(signIn.after).to.include({ attempt: 2, flaky: true });
      const row = await db.testCase.findUnique({ where: { id: signIn.after!.attemptId } });
      expect([row.testId, row.attempt, row.status]).to.deep.equal(['Shop#signIn', 2, 'passed']);
    });

    it('says nothing of messages, sessions or devices', async () => {
      const text = JSON.stringify(await compare());
      for (const secret of ['no refund button', 'expected true', 'android-open', 'search-1']) {
        expect(text).to.not.contain(secret);
      }
    });

    it('filters by one change, keeping the totals of them all', async () => {
      const all = await compare();
      for (const p of PAIRS) {
        const c = await compare({ change: p.change });
        expect(changesOf(c)).to.deep.equal({ [`${p.testCase} · ${p.variant}`]: p.change });
        expect(c.matching).to.equal(1);
        expect(c.keys).to.equal(7);
        expect(c.changes).to.deep.equal(all.changes);
      }
    });
  });

  it('gives each person the changes of what they may see', async () => {
    await fixture.seedTeamPair({ teammate, creator, hidden: HIDDEN, open: OPEN });
    const read = async (who: Principal) => {
      as = who;
      const c = await compare({ name: TEAM_CURRENT, baseline: TEAM_BASELINE });
      const changes = changesOf(c);
      return [
        ...['hidden', 'retried', 'both', 'own'].map((n) => changes[`Pay#${n} · android`]),
        c.keys,
      ];
    };
    const seen = 'still_passing';
    expect(await read(admin)).to.deep.equal([seen, seen, seen, seen, 4]);
    expect(await read(teammate)).to.deep.equal([seen, seen, seen, seen, 4]);
    expect(await read(viewer)).to.deep.equal([
      'not_observed',
      'new_failure',
      seen,
      'not_observed',
      4,
    ]);
    // On no team of the pool, but the runs are its owner's: one's own runs are always seen.
    expect(await read(searchKey)).to.deep.equal([seen, seen, seen, 'not_observed', 4]);
    expect(await read(creator)).to.deep.equal(['not_observed', 'new_failure', seen, seen, 4]);
  });

  it('classifies every pair of statuses', async () => {
    const before: Test[] = [];
    const after: Test[] = [];
    const want: Record<string, string> = {};
    const verdict = (s: string) => s === 'passed' || s === 'failed';
    for (const x of [null, ...VERDICTS]) {
      for (const y of [null, ...VERDICTS]) {
        if (!x && !y) continue;
        const id = `${x}>${y}`;
        if (x) before.push([id, x]);
        if (y) after.push([id, y]);
        want[`${id} · `] = !x
          ? 'added'
          : !y
            ? 'not_observed'
            : !verdict(x) || !verdict(y)
              ? 'incomparable'
              : id === 'passed>failed'
                ? 'new_failure'
                : id === 'failed>passed'
                  ? 'recovered'
                  : x === 'failed'
                    ? 'still_failing'
                    : 'still_passing';
      }
    }
    await buildWith(BASELINE, before);
    await buildWith(CURRENT, after);
    const c = await compare({ limit: '200' });
    expect(changesOf(c)).to.deep.equal(want);
    expect(c.keys).to.equal(48);
    expect(Object.values(c.changes).reduce((a, b) => a + b)).to.equal(48);
    expect(c.changes.incomparable).to.equal(32);
    expect(c.subcounts).to.deep.equal({
      addedFailed: 1,
      newlySkipped: 2,
      newlyNotRun: 2,
      otherIncomparable: 28,
    });
  });

  it('matches keys exactly: no case, variant, suite or rename is guessed', async () => {
    await buildWith(BASELINE, [
      ['Pay#card', 'passed', 'android'],
      ['Pay#old name', 'passed'],
      ['pay#case', 'passed'],
      ['Pay#variant', 'passed', ''],
    ]);
    await buildWith(CURRENT, [
      ['Pay#card', 'failed', 'ios'],
      ['Pay#new name', 'passed'],
      ['Pay#case', 'passed'],
      ['Pay#variant', 'passed', 'android'],
    ]);
    const c = await compare();
    expect(c.changes).to.include({ added: 4, notObserved: 4, newFailure: 0, stillPassing: 0 });
  });

  it('searches text as it is written, in names and tests of any script', async () => {
    const ids = ['a%b', 'a_b', 'axb', 'a\\b', 'a/b?c&d=e', 'デバイス 😀', 'Ünïcode'];
    const name = 'ci/42 100% デ&b=1';
    await buildWith(
      'base_%/1',
      ids.map((id): Test => [id, 'passed']),
    );
    await buildWith(
      name,
      ids.map((id): Test => [id, 'failed']),
    );
    const found = async (q: string) =>
      (await compare({ name, baseline: 'base_%/1', q })).rows.map((r) => r.testCase);
    expect(await found('')).to.have.members(ids);
    expect(await found('%')).to.deep.equal(['a%b']);
    expect(await found('_')).to.deep.equal(['a_b']);
    expect(await found('\\')).to.deep.equal(['a\\b']);
    expect(await found('a/b?c&d=e')).to.deep.equal(['a/b?c&d=e']);
    expect(await found('バイス')).to.deep.equal(['デバイス 😀']);
    expect(await found('A_B')).to.deep.equal(['a_b']);
    const none = await compare({ name, baseline: 'base_%/1', q: 'nothing like it' });
    expect([none.rows, none.matching, none.next, none.keys]).to.deep.equal([[], 0, null, 7]);
  });

  describe('paging', () => {
    const pages = async (query: Record<string, string>) => {
      const rows: BuildComparison['rows'] = [];
      let cursor: string | null = '';
      while (cursor !== null) {
        const page: BuildComparison = await compare({ ...query, cursor });
        rows.push(...page.rows);
        expect(page.matching).to.be.at.least(rows.length);
        cursor = page.next;
      }
      return rows;
    };

    it('puts every row on one page, through ties in test id and the longest keys', async () => {
      const long = (c: string, n: number) => c.repeat(n);
      const tests = (status: (i: number) => string): Test[] => [
        ...['', 'a', 'android', 'ios', 'ü'].map((v, i): Test => ['Same#id', status(i), v]),
        [long('デ', 512), status(1), long('デ', 100)],
        [long('デ', 512), status(1), long('"', 100)],
        [long('\u0001', 512), status(1), long('\u0001', 100)],
        ...Array.from({ length: 9 }, (_, i): Test => [`T#${i}`, status(i)]),
      ];
      await buildWith(
        BASELINE,
        tests(() => 'passed'),
      );
      await buildWith(
        CURRENT,
        tests((i) => (i % 2 ? 'failed' : 'passed')),
      );
      const whole = (await compare({ limit: '200' })).rows;
      expect(whole).to.have.length(17);
      for (const limit of ['1', '2', '5', '16', '17']) {
        expect(await pages({ limit }), limit).to.deep.equal(whole);
      }
      const failed = whole.filter((r) => r.change === 'new_failure');
      expect(await pages({ limit: '2', change: 'new_failure' })).to.deep.equal(failed);
    });

    it('answers 409 once a report changes anything the caller sees, and works again from the start', async () => {
      await fixture.seedWorkedExample(teammate);
      const first = await compare({ limit: '2' });
      const next = { ...PAIR, limit: '2', cursor: first.next! };
      expect((await get('/comparison', next)).status).to.equal(200);
      // In place: the same attempt, another verdict.
      await setStatus('Shop#checkout', 'failed');
      expect(await refusal(next)).to.deep.equal([409, 'comparison_changed']);
      expect((await compare({ limit: '200' })).changes.newFailure).to.equal(2);
    });

    it('says nothing to a viewer of a change they may not see', async () => {
      await fixture.seedTeamPair({ teammate, creator, hidden: HIDDEN, open: OPEN });
      const pair = { name: TEAM_CURRENT, baseline: TEAM_BASELINE, limit: '1' };
      as = viewer;
      const theirs = await compare(pair);
      as = admin;
      const all = await compare(pair);
      await fixture.run('team-hidden-2', 'failed', {
        build: TEAM_CURRENT,
        by: teammate,
        udid: HIDDEN,
        testCase: 'Pay#hidden',
      });
      expect(await refusal({ ...pair, cursor: all.next! })).to.deep.equal([
        409,
        'comparison_changed',
      ]);
      as = viewer;
      expect((await get('/comparison', { ...pair, cursor: theirs.next! })).status).to.equal(200);
    });

    it('refuses a cursor of other builds or filters, and one that is not a cursor', async () => {
      await fixture.seedWorkedExample(teammate);
      const { next } = await compare({ limit: '1' });
      const cursor = next!;
      for (const query of [
        { ...PAIR, cursor, change: 'added' },
        { ...PAIR, cursor, q: 'Shop' },
        { name: BASELINE, baseline: CURRENT, cursor },
        { ...PAIR, cursor: 'bm90IG9uZQ' },
        { ...PAIR, cursor: `${cursor}!` },
      ]) {
        expect(await refusal(query), JSON.stringify(query)).to.deep.equal([400, 'bad_cursor']);
      }
    });
  });

  describe('who may compare', () => {
    it('answers one 404 for a missing or hidden build on either side, with an old cursor too', async () => {
      await fixture.seedWorkedExample(teammate);
      await fixture.run('team-only', 'success', {
        build: 'team-only',
        by: teammate,
        udid: HIDDEN,
        testCase: 'Pay#x',
      });
      const { next } = await compare({ limit: '1' });
      const body = async (query: Record<string, string>) => {
        const res = await get('/comparison', query);
        expect(res.status, JSON.stringify(query)).to.equal(404);
        return JSON.stringify(res.body);
      };
      as = viewer;
      const answers = [
        await body({ ...PAIR, name: 'no-such-build' }),
        await body({ ...PAIR, baseline: 'no-such-build' }),
        await body({ ...PAIR, name: 'team-only' }),
        await body({ ...PAIR, baseline: 'team-only' }),
        // Before anything is said of the two together.
        await body({ name: 'team-only', baseline: 'team-only' }),
      ];
      as = adminB;
      answers.push(await body(PAIR), await body({ ...PAIR, cursor: next! }));
      expect(new Set(answers).size).to.equal(1);
      as = teammate;
      expect((await compare({ baseline: 'team-only' })).changes.notObserved).to.equal(1);
    });

    it('takes a baseline back when its phone goes into a pool', async () => {
      const run = (id: string, build: string, udid: string) =>
        fixture.run(id, 'success', { build, by: teammate, udid, testCase: `T#${id}` });
      await run('b1', BASELINE, 'phone-later');
      await run('c1', CURRENT, OPEN);
      await run('c2', CURRENT, OPEN);
      as = viewer;
      const { next } = await compare({ limit: '1' });
      await db.device.create({
        data: {
          udid: 'phone-later',
          host: 'mac-1',
          nodeId: 'node-1',
          name: 'later',
          platform: 'android',
          sdk: '15',
          organizationId: A,
        },
      });
      const pool = await db.devicePool.findFirst({ where: { name: 'payments-phones' } });
      await new DeviceSetService(db).update(A, 'pool', pool.id, {
        devices: [HIDDEN, 'phone-later'],
      });
      const stale = { ...PAIR, limit: '1', cursor: next! };
      expect(await refusal(stale)).to.deep.equal([404, 'unknown_build']);
    });

    it('keeps organisations apart when both use the same names', async () => {
      await fixture.seedWorkedExample(teammate);
      await fixture.seedWorkedExample(adminB, 'b-');
      await setStatus('Shop#checkout', 'failed');
      as = adminB;
      expect((await compare()).changes.newFailure).to.equal(1);
      as = admin;
      expect((await compare()).changes.newFailure).to.equal(2);
    });
  });

  describe('what it refuses', () => {
    it('bad input, naming it', async () => {
      await fixture.seedWorkedExample(teammate);
      const twice = (key: string, value: string) => {
        const query = new URLSearchParams(PAIR);
        query.append(key, value);
        query.append(key, value);
        return query;
      };
      for (const query of [
        {},
        { name: CURRENT },
        { baseline: BASELINE },
        { ...PAIR, baseline: ' ' },
        { ...PAIR, baseline: 'a\u0000' },
        { ...PAIR, name: 'x'.repeat(201) },
        { ...PAIR, change: 'missing' },
        { ...PAIR, limit: '0' },
        { ...PAIR, limit: '1.5' },
        { ...PAIR, limit: 'ten' },
        { ...PAIR, q: 'x'.repeat(101) },
        { ...PAIR, q: 'a\u0000' },
        { ...PAIR, allowDifferentRepository: 'yes' },
        ...['name', 'baseline', 'change', 'q', 'limit', 'cursor', 'allowDifferentRepository'].map(
          (key) => twice(key, 'x'),
        ),
      ] as Query[]) {
        expect(await refusal(query), JSON.stringify(query)).to.deep.equal([400, 'bad_request']);
      }
      expect((await compare({ limit: '100000' })).rows).to.have.length(7);
    });

    it('a build with itself, and two builds of one name', async () => {
      await fixture.seedWorkedExample(teammate);
      const self = { name: CURRENT, baseline: CURRENT };
      expect(await refusal(self)).to.deep.equal([400, 'same_build']);
      await db.build.create({ data: { id: randomUUID(), organizationId: A, name: BASELINE } });
      expect(await refusal(PAIR)).to.deep.equal([409, 'ambiguous_build']);
    });

    it('two repositories unless told to, and it warns when one is not known', async () => {
      const of = async (before: string | undefined, after: string | undefined) => {
        await db.build.deleteMany();
        const on = (repository?: string) => (repository ? { repository } : {});
        await buildWith(BASELINE, [], on(before));
        await buildWith(CURRENT, [], on(after));
      };
      const quiet = ['baseline_no_tests', 'current_no_tests'];
      await of('acme/shop', 'https://GitHub.com/acme/shop.git');
      expect((await compare()).warnings).to.deep.equal(quiet);
      await of('acme/shop', undefined);
      expect((await compare()).warnings).to.deep.equal(['unknown_repository', ...quiet]);
      await of('acme/shop', 'acme/pay');
      expect(await refusal(PAIR)).to.deep.equal([400, 'different_repository']);
      const no = { ...PAIR, allowDifferentRepository: 'false' };
      expect(await refusal(no)).to.deep.equal([400, 'different_repository']);
      const c = await compare({ allowDifferentRepository: 'true' });
      expect(c.warnings).to.deep.equal(['different_repository', ...quiet]);
    });
  });

  it('compares a build with no tests, and says so', async () => {
    await buildWith(BASELINE, [
      ['T#1', 'passed'],
      ['T#2', 'failed'],
    ]);
    // Sessions that said nothing of a test, as when the report never came.
    await fixture.run('silent', 'success', { build: CURRENT, by: teammate });
    const c = await compare();
    expect(c.changes).to.include({ notObserved: 2, added: 0 });
    expect(c.keys).to.equal(2);
    expect(c.current).to.include({ incomplete: true, active: false, tests: null, passRate: null });
    expect(c.warnings).to.include('current_no_tests').and.not.include('baseline_no_tests');
    expect(c.matched).to.deep.equal({
      keys: 0,
      baselinePassed: 0,
      currentPassed: 0,
      baselinePassRate: null,
      currentPassRate: null,
      passRateChange: null,
    });

    const back = await compare({ name: BASELINE, baseline: CURRENT });
    expect(back.changes).to.include({ added: 2, notObserved: 0 });
    expect(back.warnings).to.include('baseline_no_tests');

    await db.testCase.deleteMany();
    const none = await compare();
    expect([none.keys, none.rows, none.next]).to.deep.equal([0, [], null]);
  });

  it('says active while a session runs, and incomplete once a test is left without a verdict', async () => {
    await buildWith(BASELINE, [['T#1', 'passed']]);
    await fixture.start('live', { build: CURRENT, by: teammate, testCase: 'T#1' });
    const flags = async () => {
      const { active, incomplete } = (await compare()).current;
      return { active, incomplete };
    };
    expect(await flags()).to.deep.equal({ active: true, incomplete: false });
    await fixture.end('live', 'success');
    expect(await flags()).to.deep.equal({ active: false, incomplete: false });
    await setStatus('T#1', 'running');
    expect(await flags()).to.deep.equal({ active: false, incomplete: true });
    expect((await compare()).baseline).to.include({ active: false, incomplete: false });
  });

  it('gives an outsider the same flags for an interrupted test and one still on a hidden phone', async () => {
    await buildWith(BASELINE, [['Pay#both', 'passed', 'android']]);
    const on = (udid: string, role: string) => ({
      build: CURRENT,
      by: teammate,
      udid,
      role,
      testCase: 'Pay#both',
    });
    await fixture.start('both-open', on(OPEN, 'payer'));
    await fixture.start('both-hidden', on(HIDDEN, 'payee'));
    await fixture.end('both-open', 'success');
    const flags = async (who: Principal) => {
      as = who;
      const { active, incomplete, tests } = (await compare()).current;
      return { active, incomplete, running: tests!.running };
    };
    expect(await flags(admin)).to.deep.equal({ active: true, incomplete: false, running: 1 });
    const stillRunning = await flags(viewer);
    // The hidden session ends without its test being settled: an interrupted attempt.
    await db.session.update({ where: { id: 'both-hidden' }, data: { status: 'failed' } });
    expect(await flags(viewer)).to.deep.equal(stillRunning);
    expect(stillRunning).to.deep.equal({ active: false, incomplete: true, running: 1 });
  });

  it('reads one moment: a report stored between its statements is not in the answer', async () => {
    await fixture.seedWorkedExample(teammate);
    let statements = 0;
    let stored = 0;
    const meddling = new Proxy(db, {
      get: (target, key) =>
        key !== '$transaction'
          ? target[key]
          : (work: (tx: any) => Promise<unknown>, options: object) =>
              target.$transaction(
                (tx: any) =>
                  work({
                    $executeRawUnsafe: (...args: any[]) => tx.$executeRawUnsafe(...args),
                    $queryRawUnsafe: async (...args: any[]) => {
                      // On another connection, committed before this statement begins.
                      if (++statements > 1) {
                        stored++;
                        await fixture.report(teammate, CURRENT, {
                          variant: 'android',
                          tests: [{ testCase: `Late#${statements}`, status: 'failed' }],
                        });
                      }
                      return tx.$queryRawUnsafe(...args);
                    },
                  }),
                options,
              ),
    });
    insights = new TestInsights(meddling);
    const c = await compare();
    expect(stored).to.be.greaterThan(2);
    expect(c.keys).to.equal(7);
    expect(c.current.tests!.total).to.equal(6);
    expect(c.rows).to.have.length(7);
    insights = new TestInsights(db);
    expect((await compare()).keys).to.equal(7 + stored);
  });

  describe('its limits', () => {
    const retryable = async () => {
      const res = await get('/comparison', PAIR);
      expect(res.status, JSON.stringify(res.body)).to.equal(503);
      expect(res.body.error).to.equal('busy');
      expect(Number(res.headers.get('retry-after'))).to.be.greaterThan(0);
      expect(res.body).to.have.all.keys('error', 'message');
    };

    /** Holds the tests' table so that no comparison can read it, while `work` runs. */
    const whileLocked = (work: () => Promise<void>) =>
      db.$transaction(
        async (tx: any) => {
          await tx.$executeRawUnsafe('LOCK TABLE test_cases IN ACCESS EXCLUSIVE MODE');
          await work();
        },
        { timeout: 30_000 },
      );

    it('gives up on a slow read with 503, and answers the next one', async () => {
      await fixture.seedWorkedExample(teammate);
      insights = new TestInsights(db, { timeoutMs: 200, concurrent: 1 });
      await whileLocked(retryable);
      // The refused one gave its place back.
      expect((await compare()).keys).to.equal(7);
    });

    it('refuses more at once than it may read, at once', async () => {
      await fixture.seedWorkedExample(teammate);
      insights = new TestInsights(db, { timeoutMs: 20_000, concurrent: 1 });
      let first: Promise<BuildComparison>;
      await whileLocked(async () => {
        first = compare();
        const deadline = Date.now() + 10_000;
        while ((insights as any).reading === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await retryable();
      });
      expect((await first!).keys).to.equal(7);
    });
  });

  describe('the Tests list while its build changes', () => {
    const list = (query: Record<string, string>) =>
      get('/test-cases', { name: CURRENT, limit: '2', ...query });

    beforeEach(() =>
      buildWith(
        CURRENT,
        ['a', 'b', 'c', 'd', 'e'].map((id): Test => [id, 'passed']),
      ),
    );

    it('answers 409 when a test moves behind the cursor, and shows it from the start', async () => {
      const { body } = await list({});
      expect(body.tests.map((t: any) => t.testCase)).to.deep.equal(['a', 'b']);
      await setStatus('d', 'failed');
      const res = await list({ cursor: body.next });
      expect([res.status, res.body.error]).to.deep.equal([409, 'tests_changed']);
      expect((await list({})).body.tests[0].testCase).to.equal('d');
    });

    it('answers 409 when a test is added, and not for a change that moves nothing', async () => {
      const { body } = await list({});
      await setStatus('a', 'skipped');
      expect((await list({ cursor: body.next })).status).to.equal(200);
      await buildWith(CURRENT, [['bb', 'passed']]);
      expect((await list({ cursor: body.next })).status).to.equal(409);
    });

    it('watches the filtered list alone', async () => {
      await buildWith(CURRENT, [
        ['x1', 'failed'],
        ['x2', 'failed'],
        ['x3', 'failed'],
      ]);
      const { body } = await list({ q: 'x' });
      await setStatus('a', 'failed');
      expect((await list({ q: 'x', cursor: body.next })).status).to.equal(200);
      expect((await list({ cursor: body.next })).status).to.equal(400);
    });

    it('finds one test by its exact id', async () => {
      await buildWith(CURRENT, [
        ['a b', 'failed', 'android'],
        ['a b', 'passed', 'ios'],
        ['A', 'passed'],
      ]);
      const ids = async (testCase: string) =>
        (await list({ testCase })).body.tests.map((t: any) => t.testCase);
      expect(await ids('a')).to.deep.equal(['a']);
      expect(await ids('a b')).to.deep.equal(['a b']);
      expect(await ids('%')).to.deep.equal([]);
      const both = (await list({ testCase: 'a b' })).body.tests[0];
      expect(both.variants.map((v: any) => v.variant)).to.deep.equal(['android', 'ios']);
      const long = 'デ'.repeat(512);
      await buildWith(CURRENT, [[long, 'passed']]);
      expect(await ids(long)).to.deep.equal([long]);
      for (const bad of ['', 'x'.repeat(513), 'a\u0000']) {
        expect((await list({ testCase: bad })).status).to.equal(400);
      }
    });
  });
});
