/**
 * What the build page's test results say, as words and rules. Pure (no React, no
 * `primitives.tsx`) so the Hub's mocha can test it: test/dashboard/web-test-results.spec.ts.
 */
import type { Tone } from './enrollmentModel';
import type { BuildInfo, TestCounts } from './runModel';
import type { TestAttempt, TestPage, TestRow, TestSessionLink, TestVariant } from './types';

/** The longest search the Hub's Tests list takes (`TEST_QUERY_MAX` there). */
export const TEST_QUERY_MAX = 100;

export const testQuery = (raw: string): string => raw.trim().slice(0, TEST_QUERY_MAX);

const VERDICT_WORDS: Record<string, { word: string; tone: Tone }> = {
  passed: { word: 'Passed', tone: 'ok' },
  failed: { word: 'Failed', tone: 'error' },
  skipped: { word: 'Skipped', tone: 'off' },
  not_run: { word: 'Not run', tone: 'warn' },
  running: { word: 'Running', tone: 'busy' },
  unknown: { word: 'No verdict', tone: 'off' },
};

/** A verdict the Hub sends; one this dashboard does not know is shown in its own words. */
export function verdictOf(status: string): { word: string; tone: Tone } {
  const known = VERDICT_WORDS[status];
  if (known) return known;
  const text = status.replace(/_/g, ' ');
  return { word: text.charAt(0).toUpperCase() + text.slice(1), tone: 'off' };
}

/** The Tests list's filter, failed first. Flaky is a mark, so it is not one. */
export const TEST_STATUS_FILTERS: [string, string][] = [
  ['', 'All'],
  ['failed', 'Failed'],
  ['unknown', 'No verdict'],
  ['not_run', 'Not run'],
  ['running', 'Running'],
  ['skipped', 'Skipped'],
  ['passed', 'Passed'],
];

const COUNT_ORDER: { key: keyof TestCounts; word: string; tone: Tone }[] = [
  { key: 'failed', word: 'failed', tone: 'error' },
  { key: 'flaky', word: 'flaky', tone: 'warn' },
  { key: 'running', word: 'running', tone: 'busy' },
  { key: 'notRun', word: 'not run', tone: 'warn' },
  { key: 'passed', word: 'passed', tone: 'ok' },
  { key: 'skipped', word: 'skipped', tone: 'off' },
  { key: 'unknown', word: 'no verdict', tone: 'off' },
];

/** The non-zero counts of a build header. Flaky is listed beside the verdicts, never summed in. */
export const testCountParts = (
  t: TestCounts,
): { key: keyof TestCounts; count: number; word: string; tone: Tone }[] =>
  COUNT_ORDER.filter((p) => t[p.key] > 0).map((p) => ({ ...p, count: t[p.key] }));

/**
 * A run URL is a link only when it is the shape the Hub stores (`buildInfoOf`,
 * src/testcases/identity.ts): at most 2000 characters, parseable, https, no user or password.
 * An older Hub row may hold anything else.
 */
export function safeRunUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  return raw;
}

export const runLinkText = (provider?: string): string => (provider ? `${provider} run` : 'CI run');

export const shortCommit = (sha: string): string => sha.slice(0, 7);

export function sourceParts(info: BuildInfo | null | undefined): {
  key: 'branch' | 'commit' | 'pullRequest' | 'repository';
  text: string;
  title?: string;
  mono: boolean;
}[] {
  if (!info) return [];
  const parts: ReturnType<typeof sourceParts> = [];
  if (info.branch) parts.push({ key: 'branch', text: info.branch, mono: true });
  if (info.commit) {
    parts.push({ key: 'commit', text: shortCommit(info.commit), title: info.commit, mono: true });
  }
  if (info.pullRequest != null) {
    parts.push({ key: 'pullRequest', text: `#${info.pullRequest}`, mono: false });
  }
  if (info.repository) parts.push({ key: 'repository', text: info.repository, mono: true });
  return parts;
}

/** The Hub's page, and the most it gives at once. */
export const PAGE = 50;
const PAGE_MAX = 200;
/** How often a list that keeps changing is begun again before its error is shown. */
const RESTARTS = 3;

/**
 * Reads a list that changed from its start until it has `want` rows. It may change again
 * meanwhile: then from the start once more, a few times. `first` is the first page of the reading
 * whose rows are given, for what a page says beside its rows.
 */
export async function readListAgain<P extends { next: string | null }, R>(
  fetchPage: (opts: { cursor: string | null; limit: number }) => Promise<P>,
  rowsOf: (page: P) => R[],
  want: number,
  changed: (err: unknown) => boolean,
): Promise<{ first: P; rows: R[]; next: string | null }> {
  for (let restart = 0; ; restart++) {
    try {
      const first = await fetchPage({ cursor: null, limit: Math.min(want, PAGE_MAX) });
      let rows = rowsOf(first);
      let next = first.next;
      while (next && rows.length < want) {
        const limit = Math.min(want - rows.length, PAGE_MAX);
        const page = await fetchPage({ cursor: next, limit });
        rows = [...rows, ...rowsOf(page)];
        next = page.next;
      }
      return { first, rows, next };
    } catch (err) {
      if (!changed(err) || restart >= RESTARTS) throw err;
    }
  }
}

/** A build's tests read again as far as was shown and one page more: "Show more" never shows less. */
export async function readAgain(
  fetchPage: (opts: { cursor: string | null; limit: number }) => Promise<TestPage>,
  shown: number,
  changed: (err: unknown) => boolean,
): Promise<TestPage> {
  const { rows, next } = await readListAgain(fetchPage, (p) => p.tests, shown + PAGE, changed);
  return { tests: rows, next };
}

/**
 * Appends a page to what is shown. The Hub refuses the next page of a list that moved; an older
 * one does not, and a test may then come back: the copy already shown stays, listed once.
 */
export function mergeTestPages(shown: TestRow[], page: TestRow[]): TestRow[] {
  const seen = new Set(shown.map((r) => r.testCase));
  return [...shown, ...page.filter((r) => !seen.has(r.testCase))];
}

/**
 * A test id as the list words it. Runners write `suite#test`, so the row's line is the test's
 * own words (what follows the first `#`) and the caption under it the suite the Hub stored, or
 * else the id's own prefix. Only a `#` that joins the two is a cut: one after a space or an
 * opening bracket (`item #2`, `pays[#3]`), or with no words after it, is part of the name, and
 * the id is shown whole. The full id stays in the row's title and in the opened row.
 */
export function testWords(row: Pick<TestRow, 'testCase' | 'suite'>): {
  title: string;
  caption: string | null;
} {
  const at = row.testCase.indexOf('#');
  const prefix = at > 0 ? row.testCase.slice(0, at) : '';
  const own = at > 0 ? row.testCase.slice(at + 1).trim() : '';
  const joins = /[^\s[({]$/.test(prefix) && own.length >= 3 && /\p{L}/u.test(own);
  if (!joins) return { title: row.testCase, caption: row.suite || null };
  return { title: own, caption: row.suite || prefix.trim() || null };
}

/**
 * Whether the list names each verdict's variant. When every test shown ran as the one same
 * variant (a build on Android only), the word on every row says nothing.
 */
export function variantsDiffer(rows: Pick<TestRow, 'variants'>[]): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.variants.length > 1) return true;
    for (const v of row.variants) seen.add(v.variant);
  }
  return seen.size > 1;
}

export const newestAttempt = (v: TestVariant): TestAttempt | null =>
  v.attempts.length > 0 ? v.attempts[v.attempts.length - 1] : null;

export const attemptsWord = (n: number): string | null => (n > 1 ? `${n} attempts` : null);

/** Every attempt before the newest, newest first (the expanded row's "Earlier attempts"). */
export const earlierAttempts = (v: TestVariant): TestAttempt[] => v.attempts.slice(0, -1).reverse();

/**
 * A linked session's platform as the dashboard's badge knows it. The Hub stores what the session
 * said (`ANDROID`, `iOS`, ...); anything else gets no badge rather than a wrong one.
 */
export function linkPlatform(raw: string | null): 'android' | 'ios' | null {
  const p = raw?.toLowerCase();
  return p === 'android' || p === 'ios' ? p : null;
}

/** The open button's words: at the test's start when the link has a window. */
export const openWord = (link: TestSessionLink): string =>
  link.from ? 'Open at test start' : 'Open session';

/** Why an attempt links to no session, or null when it links to one. */
export function noSessionWord(a: TestAttempt): string | null {
  if (a.sessions.length > 0) return null;
  if (a.source === 'report') return 'From the report only';
  if (a.status === 'not_run') return 'Never got a device';
  return 'No session';
}

const MESSAGE_MAX = 4000;

/** A failure message cut at the Hub's bound; callers render it as text, never markup. */
export const boundedMessage = (m: string | null): string | null =>
  m == null ? null : m.length > MESSAGE_MAX ? `${m.slice(0, MESSAGE_MAX)}…` : m;

/**
 * A line for a session that ended failed under a test that passed, so that reads as what it is
 * (the report decides, ADR-0061) and not as a contradiction; null for any other pair.
 */
export const failedSessionNote = (
  attemptStatus: string,
  sessionStatus: string | null,
): string | null =>
  attemptStatus === 'passed' && sessionStatus === 'failed'
    ? 'The test passed; this session ended failed, which the test did not count against itself.'
    : null;
