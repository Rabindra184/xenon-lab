import type { RunScope } from '../teams/TeamVisibility';
import type { BuildInfo } from '../testcases/identity';
import { UNKEPT_MANUAL_SQL } from './manualSessions';
import { parseTags, type SessionSummary } from './SessionHistory';

/**
 * Reads of an organisation's session history (EXE-012, EXE-019): the Sessions and Builds pages,
 * their totals and their export. Everything is counted in SQL over the whole range asked for,
 * never from a loaded page, and every query is bound to one organisation.
 *
 * The `Session` table still holds rows the retired legacy path wrote, whose statuses differ, so
 * every filter, count and export goes through one mapping: `STATUS_BUCKETS`.
 *
 * Manual sessions (the dashboard's take control) are not test runs: an unkept one is never read
 * here at all (its tester sees it only through `recentManual`), and a kept one is listed only
 * when asked for (`origin`) and is never passed, failed or running, whatever its stored status
 * (`inBucket`).
 */

/** How a stored status reads: older rows hold more than `running`, `success`, `failed`. */
export const STATUS_BUCKETS = {
  passed: ['success', 'passed', 'ended'],
  failed: ['failed', 'error', 'timeout'],
  running: ['running'],
} as const;
export type StatusBucket = keyof typeof STATUS_BUCKETS | 'other';
const BUCKETED: string[] = Object.values(STATUS_BUCKETS).flat();

/** Only a test run has a result: a manual session that ended `failed` (a lapsed lease) is other. */
const TEST_RUN = `s.origin = 'test'`;
const inBucket = (bucket: keyof typeof STATUS_BUCKETS) =>
  `(${TEST_RUN} AND s.status = ANY('{${STATUS_BUCKETS[bucket].join(',')}}'))`;
const IN_NO_BUCKET = `(NOT ${TEST_RUN} OR NOT (s.status = ANY('{${BUCKETED.join(',')}}')))`;

export function bucketOf(status: string): StatusBucket {
  for (const [bucket, statuses] of Object.entries(STATUS_BUCKETS)) {
    if ((statuses as readonly string[]).includes(status)) return bucket as StatusBucket;
  }
  return 'other';
}

/** What a listing, a summary or an export is narrowed to. */
export interface RunFilter {
  status?: StatusBucket;
  /** A build name, exactly. */
  build?: string;
  /** One tag, exactly. */
  tag?: string;
  /** One device, by udid exactly: what a multi-device build is narrowed by. */
  device?: string;
  /** One failure category, exactly (`failure_category`), as the top failure reasons filter. */
  category?: string;
  /** Only sessions that were recorded (true) or were not (false): `video_recording_enabled`. */
  recorded?: boolean;
  /** Only sessions over their `xenon:performanceThresholds` (docs/adr/0035). */
  overLimit?: boolean;
  /** Text in the name, id, failure reason, device or build name. Never the capabilities. */
  q?: string;
  /** Sessions that started at or after `since` and before `until`. */
  since?: Date;
  until?: Date;
  /** Test runs (unset: the default), kept manual sessions, or both. Unkept ones never. */
  origin?: RunOrigin;
  /**
   * Set by the router, never from a query: what the caller may not see (team pools, ADR-0038).
   * Runs on those devices are left out, except the caller's own.
   */
  scope?: RunScope | null;
}

export type RunOrigin = 'test' | 'manual' | 'all';
const ORIGINS: RunOrigin[] = ['test', 'manual', 'all'];

export class RunFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunFilterError';
  }
}

const MAX_TEXT = 200;
const STATUSES: StatusBucket[] = ['passed', 'failed', 'running', 'other'];

/** Reads a filter from a query string; throws RunFilterError for a value that is not one. */
export function runFilterFromQuery(query: Record<string, unknown>): RunFilter {
  const text = (name: string): string | undefined => {
    const v = query[name];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') throw new RunFilterError(`${name} must be given once`);
    const t = v.trim();
    if (t.length > MAX_TEXT) throw new RunFilterError(`${name} is longer than ${MAX_TEXT}`);
    return t === '' ? undefined : t;
  };
  const time = (name: string): Date | undefined => {
    const v = text(name);
    if (v === undefined) return undefined;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new RunFilterError(`${name} must be a timestamp`);
    return d;
  };
  const status = text('status');
  if (status !== undefined && !STATUSES.includes(status as StatusBucket)) {
    throw new RunFilterError(`status must be one of ${STATUSES.join(', ')}`);
  }
  const origin = text('origin');
  if (origin !== undefined && !ORIGINS.includes(origin as RunOrigin)) {
    throw new RunFilterError(`origin must be one of ${ORIGINS.join(', ')}`);
  }
  const recordedText = text('recorded');
  if (recordedText !== undefined && recordedText !== 'true' && recordedText !== 'false') {
    throw new RunFilterError('recorded must be true or false');
  }
  const recorded = recordedText === undefined ? undefined : recordedText === 'true';
  const overLimitText = text('overLimit');
  if (overLimitText !== undefined && overLimitText !== 'true') {
    throw new RunFilterError('overLimit must be true');
  }
  const filter: RunFilter = {
    ...(status ? { status: status as StatusBucket } : {}),
    ...(text('build') ? { build: text('build') } : {}),
    ...(text('tag') ? { tag: text('tag') } : {}),
    ...(text('device') ? { device: text('device') } : {}),
    ...(text('category') ? { category: text('category') } : {}),
    ...(recorded !== undefined ? { recorded } : {}),
    ...(overLimitText === 'true' ? { overLimit: true } : {}),
    ...(text('q') ? { q: text('q') } : {}),
    ...(time('since') ? { since: time('since') } : {}),
    ...(time('until') ? { until: time('until') } : {}),
    ...(origin ? { origin: origin as RunOrigin } : {}),
  };
  if (filter.since && filter.until && filter.since >= filter.until) {
    throw new RunFilterError('since must be before until');
  }
  return filter;
}

/** `%`, `_` and `\` taken literally in an ILIKE pattern. */
export const likeLiteral = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** SQL conditions on `s` (Session) and `b` (Build, left-joined), with their parameters. */
export class Where {
  readonly params: unknown[] = [];
  private readonly parts: string[] = [];

  constructor(orgId: string) {
    this.add('s.organization_id = ?', orgId);
  }

  add(sql: string, ...values: unknown[]): this {
    let out = sql;
    for (const v of values) {
      this.params.push(v);
      out = out.replace('?', `$${this.params.length}`);
    }
    this.parts.push(out);
    return this;
  }

  filter(f: RunFilter): this {
    this.scoped(f.scope).origin(f.origin);
    if (f.status === 'other') this.add(IN_NO_BUCKET);
    else if (f.status) this.add(inBucket(f.status));
    if (f.build !== undefined) this.add('b.name = ?', f.build);
    // The JSON-encoded tag as a substring of the stored array: exact, and no cast that one
    // malformed row could make fail for every row.
    if (f.tag !== undefined) this.add('strpos(s.tags, ?) > 0', JSON.stringify(f.tag));
    if (f.device !== undefined) this.add('s.device_udid = ?', f.device);
    if (f.category !== undefined) this.add('s.failure_category = ?', f.category);
    if (f.recorded !== undefined) this.add('s.video_recording_enabled = ?', f.recorded);
    if (f.overLimit) this.add(OVER_LIMIT);
    if (f.q !== undefined) {
      const pattern = `%${likeLiteral(f.q)}%`;
      this.add(
        `(s.id ILIKE ? OR s.name ILIKE ? OR s.failure_reason ILIKE ? OR s.failure_category ILIKE ?
          OR s.device_name ILIKE ?
          OR s.device_udid ILIKE ? OR b.name ILIKE ?)`,
        ...Array(7).fill(pattern),
      );
    }
    if (f.since) this.add('s."startTime" >= ?', f.since);
    if (f.until) this.add('s."startTime" < ?', f.until);
    return this;
  }

  /**
   * Never an unkept manual session, for anyone (its creator included); then test runs, kept
   * manual sessions or both.
   */
  origin(origin: RunOrigin = 'test'): this {
    this.add(`NOT ${UNKEPT_MANUAL_SQL('s')}`);
    if (origin === 'test') this.add(TEST_RUN);
    if (origin === 'manual') this.add(`s.origin = 'manual'`);
    return this;
  }

  /** Leaves out runs on devices hidden from the caller, but never the caller's own. */
  scoped(scope: RunScope | null | undefined): this {
    if (!scope || scope.hidden.length === 0) return this;
    return this.add(
      `(NOT (s.device_udid = ANY(?::text[]))
        OR EXISTS (SELECT 1 FROM session_requests xr
                    WHERE xr.id = s.id AND xr.created_by_type = ? AND xr.created_by_id = ?))`,
      scope.hidden,
      scope.actorType,
      scope.actorId,
    );
  }

  get sql(): string {
    return this.parts.join(' AND ');
  }
}

/** The session went over its performance limits (docs/adr/0035). */
const OVER_LIMIT = `EXISTS (SELECT 1 FROM session_performance sp
                    WHERE sp.session_id = s.id AND sp.organization_id = s.organization_id
                      AND sp.verdict = 'breached')`;

const COUNTS = `
  count(*) FILTER (WHERE ${OVER_LIMIT})::int AS over_limit,
  count(*)::int AS total,
  count(*) FILTER (WHERE ${inBucket('passed')})::int AS passed,
  count(*) FILTER (WHERE ${inBucket('failed')})::int AS failed,
  count(*) FILTER (WHERE ${inBucket('running')})::int AS running`;

export interface RunCounts {
  total: number;
  passed: number;
  failed: number;
  running: number;
  /** Sessions with no verdict (the legacy path's `unmarked`, say). */
  other: number;
  /** Sessions over their performance limits, whatever their result (docs/adr/0035). */
  overLimit: number;
}

export interface RunSummary {
  current: RunCounts & { medianDurationMs: number | null };
  /** The same length of time just before `since`; null without a range or for one build. */
  previous: RunCounts | null;
  /** Running now, whatever the range (within the build, for one build). */
  runningNow: number;
  /** Sessions per UTC day, oldest first, passed and failed; null without a range (all time). */
  daily: { day: string; passed: number; failed: number }[] | null;
  /** The most common failure categories among the failed sessions, most first. */
  failureCategories: { category: string; count: number }[];
}

/** One device a build ran on, with its sessions' results. */
export interface BuildDevice extends RunCounts {
  udid: string;
  name: string;
  platform: string;
}

/**
 * A build's tests, one per test id and variant, each by its newest attempt (by attempt number:
 * a report can number attempts against time, and the newest number is the current verdict).
 * `flaky`: an attempt failed and a later one passed (whatever the newest says).
 */
export interface TestCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  running: number;
  unknown: number;
  flaky: number;
}

export interface BuildSummary extends RunCounts {
  name: string;
  /**
   * `running` while a session runs. Else a test with a verdict decides (`failed` if a test's
   * newest attempt failed, else `passed` if one passed): a suite may end a session as failed on
   * purpose, and its report is authoritative (ADR-0061). With none, the sessions: `failed` if any
   * failed, else `passed`. `other` otherwise, also for a build that has no session and no test
   * verdict.
   */
  status: 'running' | 'failed' | 'passed' | 'other';
  /** Its first session's start; with no session, its first test case's (or the row's creation). */
  startedAt: string;
  lastActivityAt: string;
  /** Only for one build (`build()`): its devices, most sessions first. A test on several phones has several. */
  devices?: BuildDevice[];
  /** What the build said about its source (commit, branch, CI run); null when nothing. */
  info: BuildInfo | null;
  /** Its test cases the caller may see; null when it has none. */
  tests: TestCounts | null;
}

/**
 * The test cases of the builds `ids` the caller may see, as CTEs: `cases`, every visible attempt
 * with its test key's `flaky`, and `newest`, each (build, test id, variant)'s newest visible
 * attempt. `flaky` is the one definition counts and lists share: some attempt failed and a
 * later one passed (fail, pass, fail is flaky; its verdict is still the newest attempt's).
 * An attempt with no link (a report's, a `not_run`) is always visible; one with links is visible
 * when one of its sessions is, by the same rule as the session lists (`Where.scoped`). So a test
 * case all of whose sessions are hidden is left out of every count and list built on these.
 * `testIds` reads those tests alone, which changes nothing about them: every rule here is within
 * one test id. Its parameters start at $1 (the organisation); add more after `params.length`.
 */
export function visibleTestCases(
  orgId: string,
  ids: string[],
  scope: RunScope | null | undefined,
  testIds?: string[],
): { sql: string; params: unknown[] } {
  const where = new Where(orgId).scoped(scope);
  const params = where.params;
  params.push(ids);
  const idsAt = params.length;
  if (testIds) params.push(testIds);
  const only = testIds ? `AND tc.test_id = ANY($${params.length}::text[])` : '';
  const hiding = !!scope && scope.hidden.length > 0;
  const linkVisible = hiding
    ? `AND (NOT EXISTS (SELECT 1 FROM test_case_sessions l
                         WHERE l.test_case_id = tc.id AND l.organization_id = tc.organization_id)
            OR EXISTS (SELECT 1 FROM test_case_sessions l
                         JOIN "Session" s ON s.id = l.session_id
                                          AND s.organization_id = l.organization_id
                        WHERE l.test_case_id = tc.id AND l.organization_id = tc.organization_id
                          AND ${where.sql}))`
    : '';
  return {
    params,
    // Window functions over one sort per test key, never a lookup per attempt: a build holds up
    // to 20 000 test cases and a page of builds fifty of them.
    sql: `tc_visible AS (
        SELECT tc.* FROM test_cases tc
         WHERE tc.organization_id = $1 AND tc.build_id = ANY($${idsAt}::text[]) ${only} ${linkVisible}
      ), tc_marked AS (
        SELECT v.*,
               COALESCE(bool_or(v.status = 'failed') OVER (
                 PARTITION BY v.build_id, v.test_id, v.variant ORDER BY v.attempt
                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), false) AS failed_before
          FROM tc_visible v
      ), cases AS (
        SELECT m.*,
               bool_or(m.status = 'passed' AND m.failed_before) OVER (
                 PARTITION BY m.build_id, m.test_id, m.variant) AS flaky
          FROM tc_marked m
      ), newest AS (
        SELECT DISTINCT ON (c.build_id, c.test_id, c.variant) c.*
          FROM cases c
         ORDER BY c.build_id, c.test_id, c.variant, c.attempt DESC
      )`,
  };
}

/** The ids of the organisation's `Build` rows of this name: how every build read finds one. */
export async function buildIdsOf(db: any, orgId: string, name: string): Promise<string[]> {
  const rows: Array<{ id: string }> = await db.$queryRawUnsafe(
    `SELECT id FROM "Build" WHERE organization_id = $1 AND name = $2 ORDER BY id`,
    orgId,
    name,
  );
  return rows.map((r) => r.id);
}

/** The `Build` columns a build's information is read from. */
const INFO_COLUMNS = `b.commit_sha, b.branch, b.pull_request, b.repository, b.run_url, b.ci_provider`;

/**
 * Whether the caller may see a build of this name, as `RunHistory.build` answers one: it has a
 * test session they may see, or no test session at all (whoever may see it) and a test case or
 * information. One statement, on the client given, so a read of several builds can ask it inside
 * its own transaction.
 */
export async function buildSeen(
  db: any,
  orgId: string,
  name: string,
  scope: RunScope | null | undefined,
): Promise<boolean> {
  const where = new Where(orgId).add('b.name = ?', name).scoped(scope).origin('test');
  const [row]: Array<{ seen: boolean }> = await db.$queryRawUnsafe(
    `SELECT EXISTS (SELECT 1 FROM "Session" s
                      JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
                     WHERE ${where.sql})
         OR (NOT EXISTS (SELECT 1 FROM "Session" s
                           JOIN "Build" b ON b.id = s.build_id
                                         AND b.organization_id = s.organization_id
                          WHERE s.organization_id = $1 AND b.name = $2 AND s.origin = 'test')
             AND EXISTS (SELECT 1 FROM "Build" b
                          WHERE b.organization_id = $1 AND b.name = $2
                            AND (num_nonnulls(${INFO_COLUMNS}) > 0
                                 OR EXISTS (SELECT 1 FROM test_cases tc
                                             WHERE tc.organization_id = b.organization_id
                                               AND tc.build_id = b.id)))) AS seen`,
    ...where.params,
  );
  return row.seen;
}

function infoOf(row: any): BuildInfo | null {
  const info: BuildInfo = {
    ...(row.commit_sha != null && { commit: row.commit_sha }),
    ...(row.branch != null && { branch: row.branch }),
    ...(row.pull_request != null && { pullRequest: row.pull_request }),
    ...(row.repository != null && { repository: row.repository }),
    ...(row.run_url != null && { runUrl: row.run_url }),
    ...(row.ci_provider != null && { provider: row.ci_provider }),
  };
  return Object.keys(info).length > 0 ? info : null;
}

/** The organisation's builds of these names, with what each said about its source. */
export async function buildsNamed(
  db: any,
  orgId: string,
  names: string[],
): Promise<Array<{ id: string; name: string; info: BuildInfo | null }>> {
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT b.id, b.name, ${INFO_COLUMNS} FROM "Build" b
      WHERE b.organization_id = $1 AND b.name = ANY($2::text[]) ORDER BY b.id`,
    orgId,
    names,
  );
  return rows.map((r) => ({ id: r.id, name: r.name, info: infoOf(r) }));
}

/** Each build's test sessions the caller may see, by build id; one with none is left out. */
export async function sessionsOfBuilds(
  db: any,
  orgId: string,
  ids: string[],
  scope: RunScope | null | undefined,
): Promise<Map<string, { total: number; running: number }>> {
  const where = new Where(orgId)
    .add('s.build_id = ANY(?::text[])', ids)
    .scoped(scope)
    .origin('test');
  const rows: any[] = await db.$queryRawUnsafe(
    `SELECT s.build_id, count(*)::int AS total,
            count(*) FILTER (WHERE ${inBucket('running')})::int AS running
       FROM "Session" s WHERE ${where.sql} GROUP BY s.build_id`,
    ...where.params,
  );
  return new Map(rows.map((r) => [r.build_id, { total: r.total, running: r.running }]));
}

const counts = (row: any): RunCounts => ({
  total: row.total,
  passed: row.passed,
  failed: row.failed,
  running: row.running,
  other: row.total - row.passed - row.failed - row.running,
  overLimit: row.over_limit ?? 0,
});

const SELECT_SESSION = `
  SELECT s.id, s.name, s.status, b.name AS build, s."startTime", s."endTime", s.failure_reason,
         s.failure_category, s.device_udid, s.device_name, s.device_platform, s.device_version,
         s.video_recording_enabled, s.tags, sp.verdict AS performance, s.origin, s.capture_ca
    FROM "Session" s
    LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
    LEFT JOIN session_performance sp
      ON sp.session_id = s.id AND sp.organization_id = s.organization_id`;

/** A `Session` row as the API shows it: no capabilities, no device info blob. */
function summaryOf(row: any): SessionSummary {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    build: row.build ?? null,
    startedAt: row.startTime.toISOString(),
    endedAt: row.endTime ? row.endTime.toISOString() : null,
    failureReason: row.failure_reason,
    failureCategory: row.failure_category ?? null,
    device: {
      udid: row.device_udid,
      name: row.device_name,
      platform: row.device_platform,
      version: row.device_version,
    },
    recording: row.video_recording_enabled,
    tags: parseTags(row.tags),
    performance: row.performance ?? null,
    origin: row.origin === 'manual' ? 'manual' : 'test',
    captureCa: row.capture_ca ?? null,
  };
}

export const EXPORT_LIMIT = 5000;
/** A tester has a handful at most: each is purged a grace period after it ends. */
const RECENT_MANUAL_LIMIT = 100;

export class RunHistory {
  constructor(private readonly db: any) {}

  /**
   * Newest first. The cursor is the last row's `(startedAt, id)`: rows that started at the same
   * moment are neither skipped nor repeated across pages. `before` alone (older clients) pages by
   * time only.
   */
  async list(
    orgId: string,
    options: RunFilter & { limit?: number; before?: Date; beforeId?: string } = {},
  ): Promise<{
    sessions: SessionSummary[];
    nextBefore: string | null;
    nextBeforeId: string | null;
  }> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const where = new Where(orgId).filter(options);
    if (options.before && options.beforeId !== undefined) {
      where.add('(s."startTime", s.id) < (?, ?)', options.before, options.beforeId);
    } else if (options.before) {
      where.add('s."startTime" < ?', options.before);
    }
    const rows: any[] = await this.db.$queryRawUnsafe(
      `${SELECT_SESSION} WHERE ${where.sql} ORDER BY s."startTime" DESC, s.id DESC LIMIT ${limit + 1}`,
      ...where.params,
    );
    const page = rows.slice(0, limit).map(summaryOf);
    const last = rows.length > limit ? page[page.length - 1] : null;
    return {
      sessions: page,
      nextBefore: last ? last.startedAt : null,
      nextBeforeId: last ? last.id : null,
    };
  }

  /**
   * Which of `ids` the actor created (`session_requests.created_by_*`): the dashboard offers the
   * read-only inspector on a running test to its creator (ADR-0042, amended 2026-11-29).
   */
  async createdBy(
    orgId: string,
    ids: string[],
    actor: { type: string; id: string },
  ): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows: { id: string }[] = await this.db.sessionRequest.findMany({
      where: {
        id: { in: ids },
        organizationId: orgId,
        createdByType: actor.type,
        createdById: actor.id,
      },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /**
   * The actor's own unkept manual sessions, newest first: the only place they are listed, so the
   * tester can keep one before it is purged. Nobody else's, whatever their role. Running ones,
   * and ended ones within `graceMs` of their end (on the database's clock, as the purge sweep
   * reads it); one past it is only waiting for the sweep.
   */
  async recentManual(
    orgId: string,
    actor: { type: string; id: string },
    graceMs: number,
  ): Promise<SessionSummary[]> {
    const where = new Where(orgId)
      .add(UNKEPT_MANUAL_SQL('s'))
      .add(
        `EXISTS (SELECT 1 FROM session_requests xr
                  WHERE xr.id = s.id AND xr.organization_id = s.organization_id
                    AND xr.created_by_type = ? AND xr.created_by_id = ?)`,
        actor.type,
        actor.id,
      )
      .add(
        `(s."endTime" IS NULL OR s."endTime" >
          (now() AT TIME ZONE 'utc') - make_interval(secs => ?::double precision / 1000))`,
        graceMs,
      );
    const rows: any[] = await this.db.$queryRawUnsafe(
      `${SELECT_SESSION} WHERE ${where.sql} ORDER BY s."startTime" DESC, s.id DESC
        LIMIT ${RECENT_MANUAL_LIMIT}`,
      ...where.params,
    );
    return rows.map(summaryOf);
  }

  /** At most `EXPORT_LIMIT` rows, newest first; `truncated` when there were more. */
  async export(
    orgId: string,
    filter: RunFilter,
  ): Promise<{ sessions: SessionSummary[]; truncated: boolean }> {
    const where = new Where(orgId).filter(filter);
    const rows: any[] = await this.db.$queryRawUnsafe(
      `${SELECT_SESSION} WHERE ${where.sql} ORDER BY s."startTime" DESC, s.id DESC
        LIMIT ${EXPORT_LIMIT + 1}`,
      ...where.params,
    );
    return {
      sessions: rows.slice(0, EXPORT_LIMIT).map(summaryOf),
      truncated: rows.length > EXPORT_LIMIT,
    };
  }

  /** Every failed session matching the filter (up to the export limit): for "copy failed tests". */
  async failed(orgId: string, filter: RunFilter) {
    return this.export(orgId, { ...filter, status: 'failed' });
  }

  async summary(orgId: string, filter: RunFilter): Promise<RunSummary> {
    const where = new Where(orgId).filter(filter);
    const [row]: any[] = await this.db.$queryRawUnsafe(
      `SELECT ${COUNTS},
              percentile_cont(0.5) WITHIN GROUP (
                ORDER BY extract(epoch FROM (s."endTime" - s."startTime")) * 1000
              ) FILTER (WHERE s."endTime" IS NOT NULL) AS median
         FROM "Session" s
         LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
        WHERE ${where.sql}`,
      ...where.params,
    );
    let previous: RunCounts | null = null;
    if (filter.since && filter.build === undefined) {
      const until = filter.until ?? new Date();
      const span = until.getTime() - filter.since.getTime();
      const before = new Where(orgId).filter({
        ...filter,
        since: new Date(filter.since.getTime() - span),
        until: filter.since,
      });
      const [prev]: any[] = await this.db.$queryRawUnsafe(
        `SELECT ${COUNTS} FROM "Session" s
           LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
          WHERE ${before.sql}`,
        ...before.params,
      );
      previous = counts(prev);
    }
    const running = new Where(orgId).filter({
      ...(filter.build !== undefined ? { build: filter.build } : {}),
      status: 'running',
      scope: filter.scope,
      // With the totals' origin: manual sessions alone have no running tests to show.
      origin: filter.origin,
    });
    const [now]: any[] = await this.db.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "Session" s
         LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
        WHERE ${running.sql}`,
      ...running.params,
    );
    // Per day, for the chart; only with a range, so "all time" is not a thousand bars.
    let daily: RunSummary['daily'] = null;
    if (filter.since) {
      const rows: any[] = await this.db.$queryRawUnsafe(
        `SELECT to_char(date_trunc('day', s."startTime" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, ${COUNTS}
           FROM "Session" s
           LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
          WHERE ${where.sql}
          GROUP BY 1 ORDER BY 1 LIMIT 62`,
        ...where.params,
      );
      daily = rows.map((r) => ({ day: r.day, passed: r.passed, failed: r.failed }));
    }
    const failedWhere = new Where(orgId)
      .filter(filter)
      .add('s.failure_category IS NOT NULL')
      .add(inBucket('failed'));
    const categories: any[] = await this.db.$queryRawUnsafe(
      `SELECT s.failure_category AS category, count(*)::int AS n
         FROM "Session" s
         LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
        WHERE ${failedWhere.sql}
        GROUP BY 1 ORDER BY n DESC, 1 LIMIT 5`,
      ...failedWhere.params,
    );
    return {
      current: {
        ...counts(row),
        medianDurationMs: row.median === null ? null : Math.round(Number(row.median)),
      },
      previous,
      runningNow: now.n,
      daily,
      failureCategories: categories.map((c) => ({ category: c.category, count: c.n })),
    };
  }

  /**
   * Builds with at least one session, or with none but test cases or information, most recently
   * active first; `before` and `beforeName` continue from the previous page's last build. A build
   * with sessions is keyed by its newest session's start and seen when one of its sessions is
   * (so one whose sessions are all hidden is in no page, whatever its reports say). A build with
   * no test session at all, under any row of its name, is keyed by its newest test case's start
   * (else its creation), seen by any member, and answered as `build()` answers it: zero session
   * counts, its status from its tests (`other` with none).
   */
  async builds(
    orgId: string,
    options: {
      q?: string;
      since?: Date;
      limit?: number;
      before?: Date;
      beforeName?: string;
      scope?: RunScope | null;
    } = {},
  ): Promise<{
    builds: BuildSummary[];
    nextBefore: string | null;
    nextBeforeName: string | null;
  }> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    // Builds are test runs: no origin is asked for, so no manual session is in one.
    const where = new Where(orgId).scoped(options.scope).origin('test');
    // Name, range and cursor apply to both kinds of build through one key; `where` starts with
    // the organisation as $1, which the session-less branch shares.
    const params = where.params;
    const outer: string[] = [];
    if (options.q) {
      params.push(`%${likeLiteral(options.q)}%`);
      outer.push(`u.name ILIKE $${params.length}`);
    }
    if (options.since) {
      params.push(options.since);
      outer.push(`u.key >= $${params.length}`);
    }
    if (options.before && options.beforeName !== undefined) {
      params.push(options.before, options.beforeName);
      const n = params.length;
      outer.push(`(u.key, u.name) < ($${n - 1}, $${n})`);
    } else if (options.before) {
      params.push(options.before);
      outer.push(`u.key < $${params.length}`);
    }
    // Every column is TIMESTAMP(3), so the millisecond cursor is exact in both branches.
    const rows: any[] = await this.db.$queryRawUnsafe(
      `SELECT u.* FROM (
         SELECT b.id AS build_id, b.name, min(s."startTime") AS started,
                max(s."startTime") AS key,
                max(coalesce(s."endTime", s."startTime")) AS last_activity, ${COUNTS}
           FROM "Session" s
           JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
          WHERE ${where.sql}
          GROUP BY b.id, b.name
         UNION ALL
         SELECT b.id, b.name, coalesce(t.first_start, b."createdAt"),
                coalesce(t.last_start, b."createdAt"),
                greatest(coalesce(t.first_start, b."createdAt"), t.last_end, b."updatedAt"),
                0, 0, 0, 0, 0
           FROM "Build" b
           LEFT JOIN LATERAL (
             SELECT count(*) AS n, min(tc.started_at) AS first_start,
                    max(tc.started_at) AS last_start,
                    max(coalesce(tc.ended_at, tc.started_at)) AS last_end
               FROM test_cases tc
              WHERE tc.organization_id = b.organization_id AND tc.build_id = b.id
           ) t ON true
          WHERE b.organization_id = $1 AND b.name IS NOT NULL
            -- No test session under any row of the name, whoever may see it, as build() checks.
            AND NOT EXISTS (SELECT 1 FROM "Build" ob
                              JOIN "Session" os ON os.build_id = ob.id
                                               AND os.organization_id = ob.organization_id
                             WHERE ob.organization_id = b.organization_id AND ob.name = b.name
                               AND os.origin = 'test')
            AND (t.n > 0 OR num_nonnulls(${INFO_COLUMNS}) > 0)
       ) u
       ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
       ORDER BY u.key DESC, u.name DESC
       LIMIT ${limit + 1}`,
      ...params,
    );
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page[page.length - 1] : null;
    // One read each for the page, not one per build.
    const ids = page.map((r) => r.build_id);
    const [info, tests] = await Promise.all([
      this.infoByBuild(orgId, ids),
      this.testsByBuild(orgId, ids, options.scope),
    ]);
    return {
      builds: page.map((r) => ({
        ...buildOf(r, tests.get(r.build_id) ?? null),
        info: info.get(r.build_id) ?? null,
        tests: tests.get(r.build_id) ?? null,
      })),
      nextBefore: last ? last.key.toISOString() : null,
      nextBeforeName: last ? last.name : null,
    };
  }

  /**
   * One build by name, or null. Found when the caller may see one of its sessions (as in the
   * list), or, when it has no test session at all, when it has test cases or information (a
   * report or `PUT /builds/info` before any session): then any member sees it. A build whose
   * sessions are all hidden from the caller is null, whatever its reports say.
   */
  async build(orgId: string, name: string, scope?: RunScope | null): Promise<BuildSummary | null> {
    const where = new Where(orgId).add('b.name = ?', name).scoped(scope).origin('test');
    const [row]: any[] = await this.db.$queryRawUnsafe(
      `SELECT b.id AS build_id, b.name, min(s."startTime") AS started,
              max(coalesce(s."endTime", s."startTime")) AS last_activity, ${COUNTS}
         FROM "Session" s
         JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
        WHERE ${where.sql}
        GROUP BY b.id, b.name`,
      ...where.params,
    );
    const ids = await this.buildIds(orgId, name);
    if (!row) return this.sessionless(orgId, name, ids);
    const perDevice: any[] = await this.db.$queryRawUnsafe(
      `SELECT s.device_udid AS udid, max(s.device_name) AS name, max(s.device_platform) AS platform,
              ${COUNTS}
         FROM "Session" s
         JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id
        WHERE ${where.sql}
        GROUP BY s.device_udid
        ORDER BY count(*) DESC, s.device_udid`,
      ...where.params,
    );
    const [info, tests] = await Promise.all([
      this.infoByBuild(orgId, [row.build_id]),
      this.testsOf(orgId, ids, scope),
    ]);
    return {
      ...buildOf(row, tests),
      devices: perDevice.map((d) => {
        const c = counts(d);
        return {
          udid: d.udid,
          name: d.name ?? d.udid,
          platform: d.platform ?? '',
          ...c,
        };
      }),
      info: info.get(row.build_id) ?? null,
      tests,
    };
  }

  /** Whether `build` would answer one, without reading its counts. */
  async canSee(orgId: string, name: string, scope?: RunScope | null): Promise<boolean> {
    return buildSeen(this.db, orgId, name, scope);
  }

  /**
   * Whether a build of this name has a test session, whoever may see it: then `canSee` alone says
   * who may see (and write to) it; without one, any member may.
   */
  async buildHasSessions(orgId: string, name: string): Promise<boolean> {
    const ids = await this.buildIds(orgId, name);
    if (ids.length === 0) return false;
    const [row]: Array<{ ran: boolean }> = await this.db.$queryRawUnsafe(
      `SELECT EXISTS (SELECT 1 FROM "Session" s
                       WHERE s.organization_id = $1 AND s.build_id = ANY($2::text[])
                         AND s.origin = 'test') AS ran`,
      orgId,
      ids,
    );
    return row.ran;
  }

  /** The ids of the organisation's `Build` rows of this name (one, as SessionHistory writes them). */
  async buildIds(orgId: string, name: string): Promise<string[]> {
    return buildIdsOf(this.db, orgId, name);
  }

  /**
   * A build with no test session at all, whoever asks, known only by its test cases or its
   * information: no session counts, no devices. Null when it has neither.
   */
  private async sessionless(
    orgId: string,
    name: string,
    ids: string[],
  ): Promise<BuildSummary | null> {
    if (ids.length === 0) return null;
    const [ran]: any[] = await this.db.$queryRawUnsafe(
      `SELECT EXISTS (SELECT 1 FROM "Session" s
                       WHERE s.organization_id = $1 AND s.build_id = ANY($2::text[])
                         AND s.origin = 'test') AS ran`,
      orgId,
      ids,
    );
    if (ran.ran) return null;
    // No session, so no link: every test case is visible to any member.
    const [tests, rows] = await Promise.all([
      this.testsOf(orgId, ids, null),
      this.db.$queryRawUnsafe(
        `SELECT b.id, ${INFO_COLUMNS}, b."createdAt" AS created, b."updatedAt" AS updated,
                (SELECT min(tc.started_at) FROM test_cases tc
                  WHERE tc.organization_id = b.organization_id AND tc.build_id = b.id) AS first_test,
                (SELECT max(coalesce(tc.ended_at, tc.started_at)) FROM test_cases tc
                  WHERE tc.organization_id = b.organization_id AND tc.build_id = b.id) AS last_test
           FROM "Build" b
          WHERE b.organization_id = $1 AND b.id = ANY($2::text[])
          ORDER BY b.id`,
        orgId,
        ids,
      ) as Promise<any[]>,
    ]);
    const info = rows.map(infoOf).find((i) => i !== null) ?? null;
    if (!tests && !info) return null;
    const ms = (values: Array<Date | null>) =>
      values.filter((d): d is Date => d instanceof Date).map((d) => d.getTime());
    const started = Math.min(...ms(rows.map((r) => r.first_test ?? r.created)));
    const last = Math.max(
      started,
      ...ms(rows.map((r) => r.last_test)),
      ...ms(rows.map((r) => r.updated)),
    );
    return {
      ...buildOf(
        {
          name,
          total: 0,
          passed: 0,
          failed: 0,
          running: 0,
          over_limit: 0,
          started: new Date(started),
          last_activity: new Date(last),
        },
        tests,
      ),
      devices: [],
      info,
      tests,
    };
  }

  /** Each build's information, by build id; a build that said nothing is left out. */
  private async infoByBuild(orgId: string, ids: string[]): Promise<Map<string, BuildInfo>> {
    if (ids.length === 0) return new Map();
    const rows: any[] = await this.db.$queryRawUnsafe(
      `SELECT b.id, ${INFO_COLUMNS} FROM "Build" b
        WHERE b.organization_id = $1 AND b.id = ANY($2::text[])`,
      orgId,
      ids,
    );
    const out = new Map<string, BuildInfo>();
    for (const r of rows) {
      const info = infoOf(r);
      if (info) out.set(r.id, info);
    }
    return out;
  }

  /** The test counts of each build the caller may see a test case of, by build id. */
  private async testsByBuild(
    orgId: string,
    ids: string[],
    scope: RunScope | null | undefined,
  ): Promise<Map<string, TestCounts>> {
    if (ids.length === 0) return new Map();
    const cte = visibleTestCases(orgId, ids, scope);
    const rows: any[] = await this.db.$queryRawUnsafe(
      `WITH ${cte.sql} SELECT build_id, ${TEST_COUNTS} FROM newest GROUP BY build_id`,
      ...cte.params,
    );
    return new Map(rows.map((r) => [r.build_id, testCountsOf(r)]));
  }

  /** The test counts over all of `ids` (one build name's rows); null when none is visible. */
  private async testsOf(
    orgId: string,
    ids: string[],
    scope: RunScope | null | undefined,
  ): Promise<TestCounts | null> {
    if (ids.length === 0) return null;
    const cte = visibleTestCases(orgId, ids, scope);
    const [row]: any[] = await this.db.$queryRawUnsafe(
      `WITH ${cte.sql} SELECT ${TEST_COUNTS} FROM newest`,
      ...cte.params,
    );
    return row && row.total > 0 ? testCountsOf(row) : null;
  }
}

/** `TestCounts` over rows of `newest`; read with `testCountsOf`. */
export const TEST_COUNTS = `
  count(*)::int AS total,
  count(*) FILTER (WHERE status = 'passed')::int AS passed,
  count(*) FILTER (WHERE status = 'failed')::int AS failed,
  count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
  count(*) FILTER (WHERE status = 'not_run')::int AS not_run,
  count(*) FILTER (WHERE status = 'running')::int AS running,
  count(*) FILTER (WHERE status = 'unknown')::int AS unknown,
  count(*) FILTER (WHERE flaky)::int AS flaky`;

export const testCountsOf = (r: any): TestCounts => ({
  total: r.total,
  passed: r.passed,
  failed: r.failed,
  skipped: r.skipped,
  notRun: r.not_run,
  running: r.running,
  unknown: r.unknown,
  flaky: r.flaky,
});

/** A build's verdict word; the one rule for the list, one build and the dashboard's counts. */
export function buildStatus(
  c: { running: number; failed: number; passed: number },
  tests: Pick<TestCounts, 'failed' | 'passed'> | null,
): BuildSummary['status'] {
  // Running is the sessions' alone: a test attempt left running after its sessions ended must not
  // pin the build there (ADR-0061 known gaps).
  if (c.running > 0) return 'running';
  // Tests with a verdict decide; skipped, not run and unknown ones say nothing, so the sessions do.
  if (tests && tests.failed > 0) return 'failed';
  if (tests && tests.passed > 0) return 'passed';
  return c.failed > 0 ? 'failed' : c.passed > 0 ? 'passed' : 'other';
}

function buildOf(row: any, tests: TestCounts | null = null): Omit<BuildSummary, 'info' | 'tests'> {
  const c = counts(row);
  return {
    name: row.name,
    ...c,
    status: buildStatus(c, tests),
    startedAt: row.started.toISOString(),
    lastActivityAt: row.last_activity.toISOString(),
  };
}

const CSV_COLUMNS = [
  'id',
  'build',
  'name',
  'status',
  'result',
  'failure_reason',
  'device_platform',
  'device_version',
  'device_name',
  'device_udid',
  'started_at',
  'ended_at',
  'duration_ms',
  'tags',
  // Added last (docs/adr/0036): a reader that goes by position keeps working.
  'failure_category',
  // Its verdict against its performance limits (docs/adr/0035).
  'performance',
  // `test`, or `manual` for a kept take-control session, whose result is always `other`.
  'origin',
] as const;

/**
 * One CSV cell. Text a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, tab, CR) gets a
 * leading `'`: names and failure reasons come from tests, which anyone with a key can run.
 */
export function csvCell(value: string | number | null): string {
  if (value === null) return '';
  let s = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function sessionsCsv(sessions: SessionSummary[]): string {
  const rows = sessions.map((s) => {
    const duration = s.endedAt ? Date.parse(s.endedAt) - Date.parse(s.startedAt) : null;
    const cells: Record<(typeof CSV_COLUMNS)[number], string | number | null> = {
      id: s.id,
      build: s.build,
      name: s.name,
      status: s.status,
      result: s.origin === 'manual' ? 'other' : bucketOf(s.status),
      failure_reason: s.failureReason,
      failure_category: s.failureCategory ?? null,
      device_platform: s.device.platform,
      device_version: s.device.version,
      device_name: s.device.name,
      device_udid: s.device.udid,
      started_at: s.startedAt,
      ended_at: s.endedAt,
      duration_ms: duration,
      tags: s.tags.join(' '),
      performance: s.performance ?? null,
      origin: s.origin,
    };
    return CSV_COLUMNS.map((c) => csvCell(cells[c])).join(',');
  });
  return [CSV_COLUMNS.join(','), ...rows].join('\r\n') + '\r\n';
}

/** A file name from a build name: only safe characters, never the raw name in a header. */
export function exportFileName(
  build: string | undefined,
  format: 'csv' | 'json',
  at: Date,
): string {
  const day = at.toISOString().slice(0, 10);
  const slug = (build ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  return `${slug ? `build-${slug}` : 'sessions'}-${day}.${format}`;
}
