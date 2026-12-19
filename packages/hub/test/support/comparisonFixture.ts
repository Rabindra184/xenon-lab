/**
 * Two pairs of builds that build comparison is checked against, in SQL, REST, the CLI and the
 * dashboard (docs/plans/v0.6-test-intelligence.md, docs/adr/0064). Written the way production
 * writes them: sessions through SessionHistory, verdicts through uploaded reports.
 *
 *   build-104 → build-105   the worked example, `PAIRS`: everything visible to everyone
 *   team-104  → team-105    the same comparison read by people a team pool hides a phone from
 */
import type { Principal } from '../../src/auth/principal';
import { SessionHistory } from '../../src/session/SessionHistory';
import { parseJUnit } from '../../src/testcases/junit';
import { readJsonReport } from '../../src/testcases/jsonReport';
import { TestCaseService, type ReportResult } from '../../src/testcases/TestCaseService';
import { createHash } from 'crypto';

export const BASELINE = 'build-104';
export const CURRENT = 'build-105';
export const TEAM_BASELINE = 'team-104';
export const TEAM_CURRENT = 'team-105';

/** The seven changes a key may have; exclusive, so they sum to the keys (docs/adr/0064). */
export type Change =
  | 'new_failure'
  | 'still_failing'
  | 'recovered'
  | 'still_passing'
  | 'added'
  | 'not_observed'
  | 'incomparable';

export interface Pair {
  testCase: string;
  variant: 'android' | 'ios';
  /** The newest verdict on each side; null where the build has no such key. */
  before: string | null;
  after: string | null;
  change: Change;
  /** Attempts on the current build. */
  attempts: number;
  flaky?: boolean;
}

/** The plan's worked example. */
export const PAIRS: Pair[] = [
  {
    testCase: 'Shop#checkout',
    variant: 'android',
    before: 'passed',
    after: 'failed',
    change: 'new_failure',
    attempts: 1,
  },
  {
    testCase: 'Shop#checkout',
    variant: 'ios',
    before: 'passed',
    after: 'passed',
    change: 'still_passing',
    attempts: 1,
  },
  {
    testCase: 'Shop#search',
    variant: 'android',
    before: 'failed',
    after: 'failed',
    change: 'still_failing',
    attempts: 1,
  },
  {
    testCase: 'Shop#signIn',
    variant: 'ios',
    before: 'failed',
    after: 'passed',
    change: 'recovered',
    attempts: 2,
    flaky: true,
  },
  {
    testCase: 'Shop#export',
    variant: 'android',
    before: 'passed',
    after: 'skipped',
    change: 'incomparable',
    attempts: 1,
  },
  {
    testCase: 'Shop#refund',
    variant: 'ios',
    before: null,
    after: 'failed',
    change: 'added',
    attempts: 1,
  },
  {
    testCase: 'Shop#receipt',
    variant: 'ios',
    before: 'passed',
    after: null,
    change: 'not_observed',
    attempts: 0,
  },
];

export interface RunOptions {
  build: string;
  by: Principal;
  udid?: string;
  platform?: 'android' | 'ios';
  testCase?: string;
  role?: string;
  /** A kept take-control session. */
  manual?: boolean;
}

/** Writes sessions and reports as the Hub does, for one database. */
export class ComparisonFixture {
  readonly testCases: TestCaseService;
  readonly history: SessionHistory;

  constructor(private readonly db: any) {
    this.testCases = new TestCaseService({ db });
    this.history = new SessionHistory(db, { testCases: this.testCases });
  }

  /** A session `by` started, still running. */
  async start(id: string, o: RunOptions): Promise<void> {
    const platform = o.platform ?? 'android';
    const udid = o.udid ?? `${platform}-open`;
    await this.db.sessionRequest.create({
      data: {
        id,
        organizationId: o.by.orgId,
        state: 'ALLOCATED',
        capabilities: {},
        leaseTtlMs: 60_000,
        deadlineAt: new Date(Date.now() + 600_000),
        createdByType: o.by.actor.type,
        createdById: o.by.actor.id,
      },
    });
    await this.history.started(
      id,
      {
        'xenon:build': o.build,
        ...(o.testCase && { 'xenon:testCase': o.testCase }),
        ...(o.role && { 'xenon:role': o.role }),
      },
      {
        device: { id: `dev-${udid}`, udid, host: 'mac-1', nodeId: 'node-1', name: udid, platform },
      } as any,
      o.by.orgId,
      o.manual ? { manual: true, keptReason: 'recording' } : {},
    );
    // SessionHistory never throws (a session must run without its history): check it wrote.
    const row = await this.db.session.findUnique({ where: { id } });
    if (row?.status !== 'running') throw new Error(`session ${id} was not recorded`);
    if (o.testCase && !o.manual) {
      const links = await this.db.testCaseSession.count({ where: { sessionId: id } });
      if (links !== 1) throw new Error(`session ${id} has no test case`);
    }
  }

  async end(id: string, result: 'success' | 'failed'): Promise<void> {
    await this.history.ended(id, result, result === 'failed' ? 'assertion failed' : null);
    const row = await this.db.session.findUnique({ where: { id } });
    if (row?.status !== result) throw new Error(`session ${id} did not end ${result}`);
  }

  async run(id: string, result: 'success' | 'failed', o: RunOptions): Promise<void> {
    await this.start(id, o);
    await this.end(id, result);
  }

  /** Stores a JUnit document or a JSON report as the upload route does. */
  async report(
    by: Principal,
    build: string,
    body: string | object,
    variant: string | null = null,
  ): Promise<ReportResult> {
    const format = typeof body === 'string' ? 'junit' : 'json';
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const sha256 = createHash('sha256')
      .update(`${variant ?? ''}\u0000`)
      .update(text)
      .digest('hex');
    const repeat = await this.testCases.repeatOf(by, build, format, sha256);
    if (repeat) return repeat;
    const read =
      format === 'junit'
        ? { variant, tests: parseJUnit(text) }
        : ((r) => ({ variant: variant ?? r.variant, tests: r.tests }))(readJsonReport(body));
    return this.testCases.report(by, build, { format, sha256, ...read });
  }

  /** The worked example; ids start with `prefix` so a second organisation can hold it too. */
  async seedWorkedExample(by: Principal, prefix = ''): Promise<void> {
    const run = (id: string, result: 'success' | 'failed', o: Omit<RunOptions, 'build' | 'by'>) =>
      this.run(`${prefix}${id}`, result, { build: CURRENT, by, ...o });

    await this.testCases.setBuildInfo(by, BASELINE, { ...SOURCE, commit: 'aaaaaaa' });
    await this.report(
      by,
      BASELINE,
      junit([
        ['checkout', 'passed'],
        ['search', 'failed'],
        ['export', 'passed'],
      ]),
      'android',
    );
    await this.report(by, BASELINE, {
      variant: 'ios',
      tests: [
        { testCase: 'Shop#checkout', status: 'passed', durationMs: 1000 },
        { testCase: 'Shop#signIn', status: 'failed' },
        { testCase: 'Shop#receipt', status: 'passed' },
      ],
    });

    await this.testCases.setBuildInfo(by, CURRENT, { ...SOURCE, commit: 'bbbbbbb' });
    await run('checkout', 'failed', { testCase: 'Shop#checkout' });
    // One attempt on two phones at once.
    const search = { build: CURRENT, by, testCase: 'Shop#search' };
    await this.start(`${prefix}search-1`, { ...search, role: 'buyer' });
    await this.start(`${prefix}search-2`, { ...search, role: 'seller', udid: 'android-open-2' });
    await this.end(`${prefix}search-1`, 'failed');
    await this.end(`${prefix}search-2`, 'failed');
    // Failed, then passed on a retry.
    await run('signin-1', 'failed', { testCase: 'Shop#signIn', platform: 'ios' });
    await run('signin-2', 'success', { testCase: 'Shop#signIn', platform: 'ios' });
    await this.report(by, CURRENT, currentAndroid(), 'android');
    await this.report(by, CURRENT, {
      variant: 'ios',
      tests: [
        { testCase: 'Shop#checkout', status: 'passed', durationMs: 1200 },
        { testCase: 'Shop#signIn', status: 'passed' },
        { testCase: 'Shop#refund', status: 'failed', message: 'no refund button' },
      ],
    });
  }

  /**
   * On the baseline every test ran on `open` and passed. On the current build:
   *   Pay#hidden   passed, on the `hidden` phone only
   *   Pay#retried  failed on `open`, then passed on `hidden`
   *   Pay#both     passed, one attempt on both phones
   *   Pay#own      passed, on `hidden`, run by `creator`
   */
  async seedTeamPair(o: {
    teammate: Principal;
    creator: Principal;
    hidden: string;
    open: string;
  }): Promise<void> {
    const { teammate: by, hidden, open } = o;
    for (const name of ['hidden', 'retried', 'both', 'own']) {
      await this.run(`team-base-${name}`, 'success', {
        build: TEAM_BASELINE,
        by,
        udid: open,
        testCase: `Pay#${name}`,
      });
    }
    const on = (udid: string, testCase: string, who = by): RunOptions => ({
      build: TEAM_CURRENT,
      by: who,
      udid,
      testCase,
    });
    await this.run('team-hidden', 'success', on(hidden, 'Pay#hidden'));
    await this.run('team-retried-1', 'failed', on(open, 'Pay#retried'));
    await this.run('team-retried-2', 'success', on(hidden, 'Pay#retried'));
    await this.start('team-both-1', { ...on(open, 'Pay#both'), role: 'payer' });
    await this.start('team-both-2', { ...on(hidden, 'Pay#both'), role: 'payee' });
    await this.end('team-both-1', 'success');
    await this.end('team-both-2', 'success');
    await this.run('team-own', 'success', on(hidden, 'Pay#own', o.creator));
  }
}

const SOURCE = { repository: 'acme/shop', branch: 'main', provider: 'github' };

/** The report of the current build's Android job, byte for byte the same each time. */
export const currentAndroid = () =>
  junit([
    ['checkout', 'failed'],
    ['search', 'failed'],
    ['export', 'skipped'],
  ]);

export function junit(tests: Array<[name: string, status: 'passed' | 'failed' | 'skipped']>) {
  const body = { passed: '', failed: '<failure message="expected true"/>', skipped: '<skipped/>' };
  return `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="Shop">${tests
    .map(([name, s]) => `<testcase classname="Shop" name="${name}" time="1">${body[s]}</testcase>`)
    .join('')}</testsuite></testsuites>`;
}
