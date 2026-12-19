/**
 * What comparing two builds means (docs/adr/0064): the seven changes, their order, what a caller
 * may ask and what is answered. Pure; `TestInsights` reads the database.
 */
import type { TestCounts } from '../session/RunHistory';
import type { BuildInfo } from './identity';

/** Each key (test id and variant) has exactly one; they sum to the keys. */
export const CHANGES = [
  'new_failure',
  'still_failing',
  'recovered',
  'still_passing',
  'added',
  'not_observed',
  'incomparable',
] as const;
export type Change = (typeof CHANGES)[number];

/**
 * SQL for a key's change, from `bl` and `cu`: its newest visible attempt on the baseline and on
 * the current build, joined in full by test id and variant.
 */
export const CHANGE_SQL = `CASE
    WHEN bl.id IS NULL THEN 'added'
    WHEN cu.id IS NULL THEN 'not_observed'
    WHEN bl.status NOT IN ('passed', 'failed') OR cu.status NOT IN ('passed', 'failed')
      THEN 'incomparable'
    WHEN bl.status = 'passed' AND cu.status = 'failed' THEN 'new_failure'
    WHEN bl.status = 'failed' AND cu.status = 'failed' THEN 'still_failing'
    WHEN bl.status = 'failed' THEN 'recovered'
    ELSE 'still_passing'
  END`;

/** The order of the rows: what needs attention, then coverage, then the rest. */
export const CHANGE_RANK_SQL = `CASE
    WHEN change = 'new_failure' THEN 0
    WHEN change = 'added' AND after_status = 'failed' THEN 1
    WHEN change = 'still_failing' THEN 2
    WHEN change = 'incomparable' THEN 3
    WHEN change = 'not_observed' THEN 4
    WHEN change = 'recovered' THEN 5
    WHEN change = 'added' THEN 6
    ELSE 7
  END`;

/** One side of a key: the build's newest attempt of it the caller may see. */
export interface ComparedVerdict {
  attemptId: string;
  attempt: number;
  status: string;
  durationMs: number | null;
  flaky: boolean;
}

export interface ComparisonRow {
  testCase: string;
  /** '' when the test has none. */
  variant: string;
  change: Change;
  /** Null when the build has no attempt of this key the caller may see. */
  before: ComparedVerdict | null;
  after: ComparedVerdict | null;
}

export interface ComparedBuild {
  name: string;
  info: BuildInfo | null;
  /** A test session of it is running. */
  active: boolean;
  /**
   * Tests with no verdict and no session the caller may see running, or sessions that reported no
   * test (which a build that has just begun has too, so it can be both). One answer for a run that
   * was interrupted and for one still going on a hidden phone: telling them apart would tell of it.
   */
  incomplete: boolean;
  /** Null when it has no test the caller may see. */
  tests: TestCounts | null;
  /** passed / (passed + failed), 0 to 1; null when neither. */
  passRate: number | null;
}

export type ComparisonWarning =
  /** A side did not say its repository: the tests may not be the same tests. */
  | 'unknown_repository'
  /** Two repositories, compared because the caller said to. */
  | 'different_repository'
  /** No test of it is seen; its report may not have arrived. */
  | 'baseline_no_tests'
  | 'current_no_tests';

export interface BuildComparison {
  baseline: ComparedBuild;
  current: ComparedBuild;
  /** The database's clock when this was read. */
  observedAt: string;
  warnings: ComparisonWarning[];
  /** Over every key, whatever is filtered: the sum of `changes`. */
  keys: number;
  changes: {
    newFailure: number;
    stillFailing: number;
    recovered: number;
    stillPassing: number;
    added: number;
    notObserved: number;
    incomparable: number;
  };
  /** Parts of the totals above, never to be added to them. */
  subcounts: {
    /** Of `added`. */
    addedFailed: number;
    /** Of `incomparable`: from a verdict to skipped, to not run, and all the others. */
    newlySkipped: number;
    newlyNotRun: number;
    otherIncomparable: number;
  };
  /** The keys with a verdict on both sides, the only ones two pass rates can be compared over. */
  matched: {
    keys: number;
    baselinePassed: number;
    currentPassed: number;
    baselinePassRate: number | null;
    currentPassRate: number | null;
    /** Current less baseline, -1 to 1. */
    passRateChange: number | null;
  };
  /** Keys the filters leave, over all pages. */
  matching: number;
  rows: ComparisonRow[];
  next: string | null;
}

/** A comparison that is not answered, with the route's status and a stable code. */
export class ComparisonRefused extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 503,
    readonly code: string,
    message: string,
    /** For a 503: seconds until it is worth asking again. */
    readonly retryAfterS?: number,
  ) {
    super(message);
    this.name = 'ComparisonRefused';
  }
}

export const passRate = (passed: number, failed: number): number | null =>
  passed + failed === 0 ? null : passed / (passed + failed);

interface Repository {
  host: string | null;
  path: string;
}

/**
 * The repositories a text may name, each its path and the host it was written with, if any; none
 * for text in no known form. `my.group/sub/repo` may be a host and a path or a path alone, so it
 * is both. Only the host's case is folded: a path's case may tell two repositories apart.
 */
function repositoriesOf(text: string): Repository[] {
  const of = (host: string | null, raw: string): Repository[] => {
    const path = raw
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    if (!/^[^\s/:]+(\/[^\s/:]+)+$/.test(path)) return [];
    return [{ host: host?.toLowerCase() ?? null, path }];
  };
  if (/^(https?|ssh|git):\/\//i.test(text)) {
    if (!URL.canParse(text)) return [];
    const url = new URL(text);
    return of(url.hostname, url.pathname);
  }
  // `git@host:path`, or `host:path` when the host has a dot.
  const scp =
    /^[^\s@/:]+@([^\s/:]+):(.+)$/.exec(text) ?? /^([^\s@/:]+\.[^\s@/:]+):(.+)$/.exec(text);
  if (scp) return of(scp[1], scp[2]);
  // `github.com/owner/name`, an address with its scheme left out.
  const bare = /^([^\s@/:]+\.[^\s@/:]+)\/([^/]+\/.+)$/.exec(text);
  return [...of(null, text), ...(bare ? of(bare[1], bare[2]) : [])];
}

/**
 * Whether two builds came from one repository; null when either did not say. The name is free
 * text, so the usual ways to write one repository are the same: `owner/name`, its https, ssh and
 * `git@` addresses, with or without the scheme or `.git`. One written without a host matches any.
 */
export function sameRepository(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean | null {
  const [x, y] = [a?.trim(), b?.trim()];
  if (!x || !y) return null;
  if (x === y) return true;
  return repositoriesOf(x).some((p) =>
    repositoriesOf(y).some(
      (q) => p.path === q.path && (p.host === null || q.host === null || p.host === q.host),
    ),
  );
}

export interface ComparisonLimits {
  /** How long one statement of a comparison may run in the database. */
  timeoutMs: number;
  /** Comparisons read at once in this Hub. */
  concurrent: number;
}

export const COMPARISON_LIMITS: ComparisonLimits = { timeoutMs: 10_000, concurrent: 4 };

/**
 * `XENON_COMPARISON_TIMEOUT_MS` (100 to 60000) and `XENON_COMPARISON_CONCURRENCY` (1 to 50). A
 * value that is neither takes the default and is named in `refused`, for the caller to log.
 */
export function comparisonLimitsFromEnv(env: NodeJS.ProcessEnv): {
  limits: ComparisonLimits;
  refused: string[];
} {
  const refused: string[] = [];
  const read = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (n >= min && n <= max) return n;
    refused.push(`${name} must be a whole number from ${min} to ${max}; using ${fallback}`);
    return fallback;
  };
  const limits = {
    timeoutMs: read('XENON_COMPARISON_TIMEOUT_MS', COMPARISON_LIMITS.timeoutMs, 100, 60_000),
    concurrent: read('XENON_COMPARISON_CONCURRENCY', COMPARISON_LIMITS.concurrent, 1, 50),
  };
  return { limits, refused };
}
