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

export const VERDICTS = ['passed', 'failed', 'skipped', 'not_run', 'running', 'unknown'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const TEST_PAGE_DEFAULT = 50;
export const TEST_PAGE_MAX = 200;
/** The longest text a Tests list is searched by. */
export const TEST_QUERY_MAX = 100;
/**
 * The longest cursor this list gives: JSON writes a UTF-16 unit of a test id in at most 6 bytes
 * (`\u0001`), the rest of the object is under 32, and base64 makes 4 characters of 3 bytes.
 */
const CURSOR_MAX = Math.ceil(((TEST_ID_MAX * 6 + 32) * 4) / 3);

/** A query the list cannot answer (a cursor it did not give, a verdict that is not one). */
export class TestCaseQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TestCaseQueryError';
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

type Cursor = { r: number; t: string };

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeCursor(text: string): Cursor {
  const refuse = () => new TestCaseQueryError('cursor is not one this list gave');
  if (text.length > CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(text)) throw refuse();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw refuse();
  }
  const c = value as Partial<Cursor> | null;
  if (
    typeof c !== 'object' ||
    c === null ||
    Array.isArray(c) ||
    ![0, 1, 2].includes(c.r as number) ||
    typeof c.t !== 'string' ||
    c.t.length > TEST_ID_MAX ||
    c.t.includes('\u0000')
  ) {
    throw refuse();
  }
  return { r: c.r as number, t: c.t };
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export class TestCaseReads {
  constructor(private readonly db: any) {}

  /**
   * One page of a build's tests: a row per test id, failed first, then `unknown`/`not_run`,
   * then by test id. `status` keeps the rows with a variant of that verdict (all its variants
   * shown); `q` is text in the test id. The cursor is the last row's place, opaque. A build the
   * organisation does not have answers an empty page: whether it may be read at all is the
   * caller's to check (`RunHistory.build`).
   */
  async forBuild(
    orgId: string,
    buildName: string,
    opts: {
      status?: string;
      q?: string;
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
    const after = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
    // A limit that is no number (NaN, Infinity) takes the default rather than reaching the SQL.
    const asked = Number.isFinite(opts.limit)
      ? Math.trunc(opts.limit as number)
      : TEST_PAGE_DEFAULT;
    const limit = Math.min(Math.max(asked, 1), TEST_PAGE_MAX);

    const ids = await buildIdsOf(this.db, orgId, buildName);
    if (ids.length === 0) return { tests: [], next: null };
    const cte = visibleTestCases(orgId, ids, opts.scope);
    const params = cte.params;
    const p = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const conditions: string[] = [];
    if (opts.status !== undefined) conditions.push(`bool_or(status = ${p(opts.status)})`);
    const having = conditions.length ? `HAVING ${conditions.join(' AND ')}` : '';
    const outer: string[] = [];
    if (opts.q !== undefined && opts.q !== '') {
      outer.push(`test_id ILIKE ${p(`%${likeLiteral(opts.q)}%`)}`);
    }
    if (after) {
      const r = p(after.r);
      const t = p(after.t);
      outer.push(`(rank > ${r}::int OR (rank = ${r}::int AND test_id COLLATE "C" > ${t}::text))`);
    }
    const rows: Array<{ test_id: string; rank: number }> = await this.db.$queryRawUnsafe(
      `WITH ${cte.sql}, ranked AS (
         SELECT test_id, ${RANK} AS rank FROM newest GROUP BY test_id ${having}
       )
       SELECT test_id, rank FROM ranked
        ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
        ORDER BY rank, test_id COLLATE "C"
        LIMIT ${limit + 1}`,
      ...params,
    );
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page[page.length - 1] : null;
    return {
      tests: await this.rowsOf(
        orgId,
        ids,
        opts.scope,
        page.map((r) => r.test_id),
      ),
      next: last ? encodeCursor({ r: last.rank, t: last.test_id }) : null,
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
    const cte = visibleTestCases(orgId, ids, scope);
    cte.params.push(testIds);
    const attempts: any[] = await this.db.$queryRawUnsafe(
      `WITH ${cte.sql}
       SELECT id, test_id, suite, variant, attempt, status, source, started_at, duration_ms,
              failure_message, flaky
         FROM cases WHERE test_id = ANY($${cte.params.length}::text[])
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
