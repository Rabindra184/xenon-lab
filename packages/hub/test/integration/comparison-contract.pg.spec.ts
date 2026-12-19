/**
 * What comparing two builds rests on (docs/adr/0064, docs/plans/v0.6-test-intelligence.md step 1):
 * every surface that reads a build's tests gives one answer for one caller, and that answer is of
 * what the caller may see. `/builds/by-name`, `/builds/test-cases` and `xenon builds tests`, over
 * HTTP, against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { run } from '../../../cli/src/index';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { makeV1BuildRouter } from '../../src/routers/v1-build.router';
import { RunHistory, type TestCounts } from '../../src/session/RunHistory';
import { TeamService } from '../../src/teams/TeamService';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { TestCaseReads, type TestAttempt } from '../../src/testcases/TestCaseReads';
import { buildIdFor } from '../../src/testcases/TestCaseService';
import {
  BASELINE,
  CURRENT,
  ComparisonFixture,
  PAIRS,
  TEAM_BASELINE,
  TEAM_CURRENT,
  currentAndroid,
  junit,
  type Pair,
} from '../support/comparisonFixture';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const A = DEFAULT_ORG_ID;
const B = 'org_comparison_b';
const HIDDEN = 'phone-payments';
const OPEN = 'phone-open';

type Verdict = { status: string; flaky: boolean; attempts: TestAttempt[] };
type Read = { tests: TestCounts | null; status: string; verdicts: Map<string, Verdict> };

(TEST_DATABASE_URL ? describe : describe.skip)(
  'What build comparison rests on (real Postgres)',
  function () {
    this.timeout(120_000);
    let testDb: TestDb;
    let db: any;
    let runs: RunHistory;
    let reads: TestCaseReads;
    let visibility: TeamVisibility;
    let fixture: ComparisonFixture;
    let server: http.Server;
    let base: string;
    let as: Principal;

    let admin: Principal;
    /** On no team. */
    let viewer: Principal;
    /** On no team, and the creator of one run on the hidden phone. */
    let creator: Principal;
    let teammate: Principal;
    /** The teammate's key, limited to the pool's team, and to another team of theirs. */
    let paymentsKey: Principal;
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
      testDb = createTestDb('comparison_contract');
      db = testDb.db;
      runs = new RunHistory(db);
      reads = new TestCaseReads(db);
      visibility = new TeamVisibility(db);
      fixture = new ComparisonFixture(db);
      await db.organization.create({ data: { id: B, name: 'B', slug: 'comparison-b' } });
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
      paymentsKey = { ...teammate, teamId: payments.id };
      searchKey = { ...teammate, teamId: search.id };

      const app = express();
      app.use((req, _res, next) => {
        req.principal = as;
        next();
      });
      app.use('/xenon/api/v1/builds', makeV1BuildRouter(runs, visibility, undefined, reads));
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
      await db.testCaseSession.deleteMany();
      await db.testCase.deleteMany();
      await db.testReport.deleteMany();
      await db.session.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.build.deleteMany();
    });

    const get = async (path: string, query: Record<string, string>) => {
      const res = await fetch(`${base}/xenon/api/v1/builds${path}?${new URLSearchParams(query)}`);
      return { status: res.status, body: (await res.json()) as any };
    };
    const keyOf = (testCase: string, variant: string) => `${testCase} · ${variant}`;

    /** The build as `who` reads it, the same from all three surfaces or the test fails. */
    async function read(who: Principal, build: string): Promise<Read> {
      as = who;
      const summary = await get('/by-name', { name: build });
      expect(summary.status, build).to.equal(200);

      // Two at a time, so paging is part of what must agree.
      const verdicts = new Map<string, Verdict>();
      let cursor: string | null = '';
      while (cursor !== null) {
        const page: any = await get('/test-cases', { name: build, limit: '2', cursor });
        expect(page.status, JSON.stringify(page.body)).to.equal(200);
        for (const t of page.body.tests) {
          for (const v of t.variants) {
            const key = keyOf(t.testCase, v.variant);
            expect(verdicts.has(key), `${key} twice`).to.equal(false);
            verdicts.set(key, v);
          }
        }
        cursor = page.body.next;
      }
      const count = (status: string) =>
        [...verdicts.values()].filter((v) => v.status === status).length;
      const listed = {
        total: verdicts.size,
        passed: count('passed'),
        failed: count('failed'),
        skipped: count('skipped'),
        notRun: count('not_run'),
        running: count('running'),
        unknown: count('unknown'),
        flaky: [...verdicts.values()].filter((v) => v.flaky).length,
      };
      expect(summary.body.tests).to.deep.equal(verdicts.size ? listed : null);

      let out = '';
      let err = '';
      const code = await run(['builds', 'tests', '--build', build, '--all', '--json'], {
        env: { XENON_HUB_URL: base, XENON_API_KEY: 'xk_test' },
        io: { out: (t) => (out += t), err: (t) => (err += t) },
      });
      expect(code, err).to.equal(listed.failed > 0 ? 1 : 0);
      const cli = JSON.parse(out).flatMap((t: any) =>
        t.variants.map((v: any) => [keyOf(t.testCase, v.variant), v]),
      );
      expect(Object.fromEntries(cli)).to.deep.equal(Object.fromEntries(verdicts));

      return { tests: summary.body.tests, status: summary.body.status, verdicts };
    }

    const statuses = (r: Read) =>
      Object.fromEntries([...r.verdicts].map(([key, v]) => [key, v.status]));

    describe('the worked example', () => {
      it('labels each pair as ADR-0064 classifies it', () => {
        const verdict = (s: string | null) => s === 'passed' || s === 'failed';
        const changeOf = (p: Pair): Pair['change'] => {
          if (p.before === null) return 'added';
          if (p.after === null) return 'not_observed';
          if (!verdict(p.before) || !verdict(p.after)) return 'incomparable';
          if (p.before === 'passed') return p.after === 'passed' ? 'still_passing' : 'new_failure';
          return p.after === 'passed' ? 'recovered' : 'still_failing';
        };
        for (const p of PAIRS) expect(p.change, p.testCase).to.equal(changeOf(p));
        // One of each, so a comparison that confuses two of them fails on this fixture.
        expect(new Set(PAIRS.map((p) => p.change)).size).to.equal(7);
      });

      const side = (of: (p: Pair) => string | null) =>
        Object.fromEntries(
          PAIRS.filter((p) => of(p) !== null).map((p) => [keyOf(p.testCase, p.variant), of(p)]),
        );

      it('reads the same to everyone, on every surface', async () => {
        await fixture.seedWorkedExample(teammate);
        for (const who of [admin, viewer, creator, teammate, paymentsKey, searchKey]) {
          const before = await read(who, BASELINE);
          const after = await read(who, CURRENT);
          expect(statuses(before)).to.deep.equal(side((p) => p.before));
          expect(statuses(after)).to.deep.equal(side((p) => p.after));
          // Six keys, two passes, three failures and one skip: a pass rate of 2/5.
          expect(after.tests).to.deep.equal({
            total: 6,
            passed: 2,
            failed: 3,
            skipped: 1,
            notRun: 0,
            running: 0,
            unknown: 0,
            flaky: 1,
          });
          for (const p of PAIRS.filter((x) => x.after !== null)) {
            const v = after.verdicts.get(keyOf(p.testCase, p.variant))!;
            expect(v.attempts.length, p.testCase).to.equal(p.attempts);
            expect(v.flaky, p.testCase).to.equal(p.flaky ?? false);
          }
        }
      });

      it('keeps a test on two phones one test, and a report-only build has no sessions to open', async () => {
        await fixture.seedWorkedExample(teammate);
        const after = await read(admin, CURRENT);
        const search = after.verdicts.get(keyOf('Shop#search', 'android'))!.attempts[0];
        expect(search.sessions.map((s) => [s.sessionId, s.role])).to.have.deep.members([
          ['search-1', 'buyer'],
          ['search-2', 'seller'],
        ]);
        const before = await read(admin, BASELINE);
        expect((await runs.build(A, BASELINE))!.total).to.equal(0);
        for (const v of before.verdicts.values()) {
          expect(v.attempts.flatMap((a) => a.sessions)).to.deep.equal([]);
        }
      });

      it('is unchanged by the same report sent again', async () => {
        await fixture.seedWorkedExample(teammate);
        const before = await read(admin, CURRENT);
        const again = await fixture.report(teammate, CURRENT, currentAndroid(), 'android');
        expect(again.repeated).to.equal(true);
        expect(await read(admin, CURRENT)).to.deep.equal(before);
      });

      it("never mixes another organisation's builds, the same names and tests in both", async () => {
        await fixture.seedWorkedExample(teammate);
        const before = await read(admin, CURRENT);
        await fixture.seedWorkedExample(adminB, 'b-');
        expect(await read(admin, CURRENT)).to.deep.equal(before);
        const theirs = await read(adminB, CURRENT);
        expect(statuses(theirs)).to.deep.equal(statuses(before));
        const opened = [...theirs.verdicts.values()].flatMap((v) =>
          v.attempts.flatMap((a) => a.sessions.map((s) => s.sessionId)),
        );
        expect(opened).to.have.length(5);
        for (const id of opened) expect(id).to.match(/^b-/);
        // Theirs alone changes.
        await fixture.report(adminB, CURRENT, junit([['checkout', 'passed']]), 'android');
        expect((await read(adminB, CURRENT)).tests!.failed).to.equal(2);
        expect(await read(admin, CURRENT)).to.deep.equal(before);
      });

      it('leaves out a kept manual session, whatever it names', async () => {
        await fixture.seedWorkedExample(teammate);
        const before = await read(admin, CURRENT);
        const sessions = (await runs.build(A, CURRENT))!.total;
        await fixture.start('manual', {
          build: CURRENT,
          by: teammate,
          testCase: 'Shop#checkout',
          manual: true,
        });
        const row = await db.session.findUnique({ where: { id: 'manual' } });
        expect(row.keptAt).to.not.equal(null);
        expect(await read(admin, CURRENT)).to.deep.equal(before);
        expect((await runs.build(A, CURRENT))!.total).to.equal(sessions);
      });
    });

    describe('viewers a team pool hides a phone from', () => {
      it('gives each the newest attempt they may see, and no trace of the others', async () => {
        await fixture.seedTeamPair({ teammate, creator, hidden: HIDDEN, open: OPEN });
        const all = {
          'Pay#hidden · android': 'passed',
          'Pay#retried · android': 'passed',
          'Pay#both · android': 'passed',
          'Pay#own · android': 'passed',
        };
        for (const who of [admin, teammate, paymentsKey]) {
          const r = await read(who, TEAM_CURRENT);
          expect(statuses(r)).to.deep.equal(all);
          expect(r.tests!.flaky).to.equal(1);
        }

        // The passing retry ran on the hidden phone: the visible failure is the verdict.
        const outside = { 'Pay#retried · android': 'failed', 'Pay#both · android': 'passed' };
        const seen = await read(viewer, TEAM_CURRENT);
        expect(statuses(seen)).to.deep.equal(outside);
        expect(seen.tests!.flaky).to.equal(0);
        const both = seen.verdicts.get('Pay#both · android')!.attempts[0].sessions;
        expect(both.map((s) => s.sessionId)).to.deep.equal(['team-both-1']);
        const said = JSON.stringify([...seen.verdicts]);
        expect(said).to.not.contain(HIDDEN);
        expect(said).to.not.contain('team-retried-2');
        // Their own run stays theirs to see.
        expect(statuses(await read(creator, TEAM_CURRENT))).to.deep.equal({
          ...outside,
          'Pay#own · android': 'passed',
        });
        // A key limited to another team keeps its owner's runs, and loses the creator's.
        const { 'Pay#own · android': _own, ...ownRuns } = all;
        expect(statuses(await read(searchKey, TEAM_CURRENT))).to.deep.equal(ownRuns);
        for (const who of [admin, viewer, creator, teammate, searchKey]) {
          expect(statuses(await read(who, TEAM_BASELINE))).to.deep.equal(all);
        }
      });
    });

    describe('states a comparison has to tell apart', () => {
      it('a late report changes a verdict under the same attempt id', async () => {
        await fixture.run('late', 'failed', { build: 'late', by: teammate, testCase: 'Shop#late' });
        const before = (await read(admin, 'late')).verdicts.get('Shop#late · android')!;
        expect(before.status).to.equal('failed');
        await fixture.report(teammate, 'late', junit([['late', 'passed']]), 'android');
        const after = (await read(admin, 'late')).verdicts.get('Shop#late · android')!;
        expect(after.status).to.equal('passed');
        expect(after.attempts.map((a) => [a.id, a.attempt])).to.deep.equal(
          before.attempts.map((a) => [a.id, a.attempt]),
        );
      });

      it('an interrupted attempt stays running while its build does not', async () => {
        await fixture.run('done', 'success', { build: 'cut', by: teammate, testCase: 'Shop#done' });
        await fixture.start('cut', { build: 'cut', by: teammate, testCase: 'Shop#cut' });
        // The session's row closed and its test case never settled (ADR-0061, known gaps).
        await db.session.update({
          where: { id: 'cut' },
          data: { status: 'failed', endTime: new Date() },
        });
        const r = await read(admin, 'cut');
        expect(r.tests).to.include({ total: 2, passed: 1, running: 1 });
        expect(r.status).to.equal('passed');
        expect((await runs.build(A, 'cut'))!.running).to.equal(0);
      });

      it('a build with sessions and no reported test says it has none, not that it has zero', async () => {
        await fixture.run('bare', 'success', { build: 'bare', by: teammate });
        const r = await read(admin, 'bare');
        expect(r.tests).to.equal(null);
        expect((await runs.build(A, 'bare'))!.total).to.equal(1);
      });

      it('a passing test stays passed when its session failed', async () => {
        await fixture.run('crashy', 'failed', { build: 'odd', by: teammate, testCase: 'Shop#odd' });
        await fixture.report(teammate, 'odd', junit([['odd', 'passed']]), 'android');
        const r = await read(admin, 'odd');
        expect(statuses(r)).to.deep.equal({ 'Shop#odd · android': 'passed' });
        expect(r.status).to.equal('passed');
        expect((await runs.build(A, 'odd'))!.failed).to.equal(1);
      });

      it('pages through the longest test ids of any script', async () => {
        const longest = ['検', '\u0001', '😀'].flatMap((c) =>
          ['a', 'b'].map((last) => c.repeat(Math.floor(510 / c.length)) + last),
        );
        await fixture.report(teammate, 'long', {
          variant: 'v'.repeat(100),
          tests: longest.map((testCase) => ({ testCase, status: 'passed' })),
        });
        expect((await read(admin, 'long')).verdicts.size).to.equal(longest.length);
      });
    });

    describe('who may see a build', () => {
      it('is one rule, with or without reading the build', async () => {
        await fixture.seedWorkedExample(teammate);
        await fixture.seedTeamPair({ teammate, creator, hidden: HIDDEN, open: OPEN });
        const on = { by: teammate, udid: HIDDEN };
        await fixture.run('secret', 'success', { build: 'secret', testCase: 'S#x', ...on });
        await fixture.report(teammate, 'secret', junit([['reported', 'passed']]), 'android');
        await fixture.run('theirs', 'success', { build: 'theirs', by: creator, udid: HIDDEN });
        await fixture.testCases.setBuildInfo(teammate, 'info-only', { branch: 'main' });
        await fixture.start('kept', { build: 'manual-only', by: teammate, manual: true });
        await db.build.create({
          data: { id: buildIdFor(A, 'empty'), name: 'empty', organizationId: A },
        });

        const seenBy = async (who: Principal) => {
          const scope = await visibility.runScope(who);
          const seen: string[] = [];
          for (const name of [
            ...[BASELINE, CURRENT, TEAM_BASELINE, TEAM_CURRENT],
            ...['secret', 'theirs', 'info-only', 'manual-only', 'empty', 'nope'],
          ]) {
            const answer = await runs.canSee(who.orgId, name, scope);
            const build = await runs.build(who.orgId, name, scope);
            expect(answer, `${name}`).to.equal(build !== null);
            as = who;
            expect((await get('/test-cases', { name })).status, name).to.equal(answer ? 200 : 404);
            if (answer) seen.push(name);
          }
          return seen;
        };
        const everyone = [BASELINE, CURRENT, TEAM_BASELINE, TEAM_CURRENT];
        expect(await seenBy(admin)).to.deep.equal([...everyone, 'secret', 'theirs', 'info-only']);
        expect(await seenBy(viewer)).to.deep.equal([...everyone, 'info-only']);
        expect(await seenBy(creator)).to.deep.equal([...everyone, 'theirs', 'info-only']);
        expect(await seenBy(adminB)).to.deep.equal([]);
      });
    });
  },
);
