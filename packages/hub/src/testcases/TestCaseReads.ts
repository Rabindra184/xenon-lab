/**
 * Reading test cases (docs/superpowers/specs/2026-12-06-test-case-results-design.md, "Reading"):
 * a build's Tests list, one row per test id with a verdict per variant and every attempt under
 * it, and the test cases one session served. Every read is bound to one organisation, and a
 * caller's team scope (ADR-0038) is applied to links exactly as the session lists apply it:
 * `visibleTestCases` is the one rule, shared with the build's counts.
 */
import {
  STATUS_BUCKETS,
  Where,
  buildIdsOf,
  likeLiteral,
  visibleTestCases,
} from '../session/RunHistory';
import type { RunScope } from '../teams/TeamVisibility';
import { TEST_ID_MAX } from './identity';
import { bindingOf, decodeCursor, encodeCursor, fingerprintSql } from './listCursor';

export const VERDICTS = ['passed', 'failed', 'skipped', 'not_run', 'running', 'unknown'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const TEST_PAGE_DEFAULT = 50;
export const TEST_PAGE_MAX = 200;
/** The longest text a Tests list is searched by. */
export const TEST_QUERY_MAX = 100;

/** A query the list cannot answer (a cursor it did not give, a verdict that is not one). */
export class TestCaseQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TestCaseQueryError';
  }
}

/** The list reads differently than when its cursor was given: page it again from the start. */
export class TestListChanged extends Error {
  constructor() {
    super('The tests changed while they were paged; start again from the first page');
    this.name = 'TestListChanged';
  }
}

export interface TestSession {
  sessionId: string;
  role: string | null;
  device: { name: string | null; platform: string | null };
  /** The test's window on the session; both null for a whole-session link. */
  from: string | null;
  to: string | null;
  /**
   * What this session said for the test: a window's `endTest` verdict (`running` while open,
   * `unknown` when it closed without one); for a whole-session link, how the session ended
   * (`running`, `passed`, `failed`, or `unknown`).
   */
  status: string;
}

export interface TestAttempt {
  id: string;
  attempt: number;
  status: string;
  /** `session` or `report`: where its verdict came from. */
  source: string;
  startedAt: string;
  durationMs: number | null;
  /** The failure text a test or report gave, at most 4000 characters. */
  message: string | null;
  sessions: TestSession[];
}

export interface TestVariant {
  /** '' when the test has none. */
  variant: string;
  /** Its newest attempt's (by attempt number). */
  status: string;
  /** An attempt failed and a later one passed (the status is still the newest attempt's). */
  flaky: boolean;
  /** Oldest first. */
  attempts: TestAttempt[];
}

export interface TestRow {
  testCase: string;
  suite: string | null;
  variants: TestVariant[];
}

export interface SessionTestCase {
  testCaseId: string;
  testCase: string;
  suite: string | null;
  variant: string;
  attempt: number;
  /** The test case's verdict (all its sessions and any report together). */
  status: string;
  /** The failure text its test or a report gave, at most 4000 characters (as on the build). */
  message: string | null;
  role: string | null;
  /** This session's own window's `endTest` verdict; null while it runs or when none was given. */
  windowStatus: string | null;
  from: string | null;
  to: string | null;
}

/** A row's place: failed first, then no verdict or not run, then the rest. */
const RANK = `min(CASE WHEN status = 'failed' THEN 0
                      WHEN status IN ('unknown', 'not_run') THEN 1
                      ELSE 2 END)`;

const statusList = (bucket: keyof typeof STATUS_BUCKETS) =>
  STATUS_BUCKETS[bucket].map((s) => `'${s}'`).join(', ');

/** A link's own verdict, as `TestCaseService.settle` reads it. */
const LINK_STATUS = `CASE
    WHEN l.from_at IS NOT NULL THEN COALESCE(l.status, 'running')
    WHEN s.status IN (${statusList('running')}) THEN 'running'
    WHEN s.status IN (${statusList('failed')}) THEN 'failed'
    WHEN s.status IN (${statusList('passed')}) THEN 'passed'
    ELSE 'unknown'
  END`;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export class TestCaseReads {
  constructor(private readonly db: any) {}

  /**
   * One page of a build's tests: a row per test id, failed first, then `unknown`/`not_run`,
   * then by test id. `status` keeps the rows with a variant of that verdict (all its variants
   * shown); `q` is text in the test id, `testCase` one id exactly. The order follows the live
   * verdicts, so a cursor of a list that has since moved is `TestListChanged`: a test that fails
   * while its build is paged would otherwise be on no page (docs/adr/0064). A build the
   * organisation does not have answers an empty page: whether it may be read at all is the
   * caller's to check (`buildSeen`).
   */
  async forBuild(
    orgId: string,
    buildName: string,
    opts: {
      status?: string;
      q?: string;
      testCase?: string;
      limit?: number;
      cursor?: string;
      scope: RunScope | null;
    },
  ): Promise<{ tests: TestRow[]; next: string | null }> {
    if (opts.status !== undefined && !VERDICTS.includes(opts.status as Verdict)) {
      throw new TestCaseQueryError(`status must be one of ${VERDICTS.join(', ')}`);
    }
    if (opts.q !== undefined && opts.q.length > TEST_QUERY_MAX) {
      throw new TestCaseQueryError(`q is longer than ${TEST_QUERY_MAX}`);
    }
    // No test id holds a NUL, and Postgres refuses one in a text parameter.
    if (opts.q?.includes('\u0000')) throw new TestCaseQueryError('q must not hold a NUL');
    if (opts.testCase !== undefined) {
      const { length } = opts.testCase;
      if (length === 0 || length > TEST_ID_MAX || opts.testCase.includes('\u0000')) {
        throw new TestCaseQueryError(`testCase must be 1 to ${TEST_ID_MAX} characters, no NUL`);
      }
    }
    const binding = bindingOf(buildName, opts.status ?? '', opts.q ?? '', opts.testCase ?? '');
    const after = opts.cursor === undefined ? null : decodeCursor(opts.cursor, binding);
    if (opts.cursor !== undefined && !after) {
      throw new TestCaseQueryError('cursor is not one this list gave');
    }
    // A limit that is no number (NaN, Infinity) takes the default rather than reaching the SQL.
    const asked = Number.isFinite(opts.limit)
      ? Math.trunc(opts.limit as number)
      : TEST_PAGE_DEFAULT;
    const limit = Math.min(Math.max(asked, 1), TEST_PAGE_MAX);

    const ids = await buildIdsOf(this.db, orgId, buildName);
    if (ids.length === 0) return { tests: [], next: null };
    const only = opts.testCase === undefined ? undefined : [opts.testCase];
    const cte = visibleTestCases(orgId, ids, opts.scope, only);
    const params = cte.params;
    const p = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const having = opts.status ? `HAVING bool_or(status = ${p(opts.status)})` : '';
    const matching = opts.q ? `WHERE test_id ILIKE ${p(`%${likeLiteral(opts.q)}%`)}` : '';
    const place = after
      ? `WHERE (rank, test_id COLLATE "C") > (${p(after.r)}::int, ${p(after.t)}::text)`
      : '';
    // The fingerprint is of the places alone: a verdict that moves nothing restarts nobody.
    const found: Array<{ fingerprint: string; test_id: string | null; rank: number }> =
      await this.db.$queryRawUnsafe(
        `WITH ${cte.sql}, ranked AS (
           SELECT test_id, ${RANK} AS rank FROM newest ${matching} GROUP BY test_id ${having}
         ), page AS (
           SELECT test_id, rank FROM ranked ${place}
            ORDER BY rank, test_id COLLATE "C"
            LIMIT ${limit + 1}
         )
         SELECT f.fingerprint, page.test_id, page.rank
           FROM (SELECT ${fingerprintSql('test_id, rank')} AS fingerprint FROM ranked) f
           LEFT JOIN page ON true
          ORDER BY page.rank, page.test_id COLLATE "C"`,
        ...params,
      );
    const { fingerprint } = found[0];
    if (after && after.f !== fingerprint) throw new TestListChanged();
    const rows = found.filter((r): r is typeof r & { test_id: string } => r.test_id !== null);
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page[page.length - 1] : null;
    return {
      tests: await this.rowsOf(
        orgId,
        ids,
        opts.scope,
        page.map((r) => r.test_id),
      ),
      next: last
        ? encodeCursor({ h: binding, f: fingerprint, r: last.rank, t: last.test_id, v: '' })
        : null,
    };
  }

  /**
   * The ids of a build's tests whose newest attempt failed in a variant, by test id, at most
   * `limit` (`truncated` when there are more): what an agent reads after a run.
   */
  async failedTestIds(
    orgId: string,
    buildName: string,
    scope: RunScope | null,
    limit: number,
  ): Promise<{ ids: string[]; truncated: boolean }> {
    const ids = await buildIdsOf(this.db, orgId, buildName);
    if (ids.length === 0) return { ids: [], truncated: false };
    const cte = visibleTestCases(orgId, ids, scope);
    const rows: Array<{ test_id: string }> = await this.db.$queryRawUnsafe(
      `WITH ${cte.sql}
       SELECT DISTINCT test_id COLLATE "C" AS test_id FROM newest WHERE status = 'failed'
        ORDER BY 1 LIMIT ${Math.max(0, Math.trunc(limit)) + 1}`,
      ...cte.params,
    );
    return {
      ids: rows.slice(0, limit).map((r) => r.test_id),
      truncated: rows.length > limit,
    };
  }

  /**
   * The test cases a session served, in the order they began on it (a whole-session link
   * first), or null when the organisation has no such session or the scope hides it. A session
   * the caller may see shows all its own links.
   */
  async forSession(
    orgId: string,
    sessionId: string,
    scope: RunScope | null,
  ): Promise<SessionTestCase[] | null> {
    const where = new Where(orgId).add('s.id = ?', sessionId).scoped(scope);
    const [seen]: any[] = await this.db.$queryRawUnsafe(
      `SELECT 1 AS ok FROM "Session" s WHERE ${where.sql}`,
      ...where.params,
    );
    if (!seen) return null;
    const rows: any[] = await this.db.$queryRawUnsafe(
      `SELECT tc.id, tc.test_id, tc.suite, tc.variant, tc.attempt, tc.status, tc.failure_message,
              l.role, l.status AS window_status, l.from_at, l.to_at
         FROM test_case_sessions l
         JOIN test_cases tc ON tc.id = l.test_case_id AND tc.organization_id = l.organization_id
        WHERE l.organization_id = $1 AND l.session_id = $2
        ORDER BY l.from_at NULLS FIRST, tc.started_at, tc.test_id COLLATE "C", tc.attempt`,
      orgId,
      sessionId,
    );
    return rows.map((r) => ({
      testCaseId: r.id,
      testCase: r.test_id,
      suite: r.suite,
      variant: r.variant,
      attempt: r.attempt,
      status: r.status,
      message: r.failure_message ?? null,
      role: r.role,
      windowStatus: r.window_status ?? null,
      from: iso(r.from_at),
      to: iso(r.to_at),
    }));
  }

  /** The rows of these test ids, in their order, with every visible attempt and link. */
  private async rowsOf(
    orgId: string,
    ids: string[],
    scope: RunScope | null,
    testIds: string[],
  ): Promise<TestRow[]> {
    if (testIds.length === 0) return [];
    const cte = visibleTestCases(orgId, ids, scope, testIds);
    const attempts: any[] = await this.db.$queryRawUnsafe(
      `WITH ${cte.sql}
       SELECT id, test_id, suite, variant, attempt, status, source, started_at, duration_ms,
              failure_message, flaky
         FROM cases
        ORDER BY variant COLLATE "C", attempt`,
      ...cte.params,
    );
    const links = new Where(orgId).scoped(scope);
    links.add(
      'l.test_case_id = ANY(?::text[])',
      attempts.map((a) => a.id),
    );
    const linkRows: any[] = await this.db.$queryRawUnsafe(
      `SELECT l.test_case_id, l.session_id, l.role, l.from_at, l.to_at, ${LINK_STATUS} AS status,
              s.device_name, s.device_platform
         FROM test_case_sessions l
         JOIN "Session" s ON s.id = l.session_id AND s.organization_id = l.organization_id
        WHERE l.organization_id = $1 AND ${links.sql}
        ORDER BY l.from_at NULLS FIRST, s."startTime", l.session_id COLLATE "C"`,
      ...links.params,
    );
    const sessionsOf = new Map<string, TestSession[]>();
    for (const l of linkRows) {
      const list = sessionsOf.get(l.test_case_id) ?? [];
      list.push({
        sessionId: l.session_id,
        role: l.role,
        device: { name: l.device_name, platform: l.device_platform },
        from: iso(l.from_at),
        to: iso(l.to_at),
        status: l.status,
      });
      sessionsOf.set(l.test_case_id, list);
    }

    const byTest = new Map<string, { suite: string | null; variants: Map<string, any[]> }>();
    for (const a of attempts) {
      const row = byTest.get(a.test_id) ?? { suite: null, variants: new Map() };
      const list = row.variants.get(a.variant) ?? [];
      list.push(a);
      row.variants.set(a.variant, list);
      byTest.set(a.test_id, row);
    }
    // A test id the page named may have gone between the two reads (a session purged): skipped.
    return testIds.flatMap((testId) => {
      const row = byTest.get(testId);
      if (!row) return [];
      const variants: TestVariant[] = [...row.variants.entries()].map(([variant, list]) => {
        const newest = list[list.length - 1];
        return {
          variant,
          status: newest.status,
          // Worked out in SQL with the counts (`visibleTestCases`), so the two never disagree.
          flaky: newest.flaky === true,
          attempts: list.map(
            (a: any): TestAttempt => ({
              id: a.id,
              attempt: a.attempt,
              status: a.status,
              source: a.source,
              startedAt: a.started_at.toISOString(),
              durationMs: a.duration_ms,
              message: a.failure_message,
              sessions: sessionsOf.get(a.id) ?? [],
            }),
          ),
        };
      });
      // The newest attempt that names a suite, across its variants.
      const suite =
        [...row.variants.values()]
          .flat()
          .sort((x: any, y: any) => y.attempt - x.attempt)
          .find((a: any) => a.suite !== null)?.suite ?? null;
      return [{ testCase: testId, suite, variants }];
    });
  }
}
