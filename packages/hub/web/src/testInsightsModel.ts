/**
 * Comparing a build with another (docs/adr/0064) as the Insights tab words it: what each change is
 * called, where it is listed, and what an answer or a refusal of the Hub means. Pure (no React, no
 * network) so the Hub's mocha can test it: test/dashboard/web-test-insights.spec.ts.
 */
import type { Tone } from './enrollmentModel';
import type { BuildInfo, TestCounts } from './runModel';
import type { TestVariant } from './types';

/** The Hub's `CHANGES`; each test and variant has exactly one. */
export const CHANGE_KEYS = [
  'new_failure',
  'still_failing',
  'recovered',
  'still_passing',
  'added',
  'not_observed',
  'incomparable',
] as const;
export type Change = (typeof CHANGE_KEYS)[number];

/** A change named in an address, or null when it names none. */
export const changeKey = (raw: string | null | undefined): Change | null =>
  CHANGE_KEYS.find((k) => k === raw) ?? null;

/** One side of a row: the build's newest attempt the viewer may see. */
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
  /** Null when the build has no attempt of it the viewer may see. */
  before: ComparedVerdict | null;
  after: ComparedVerdict | null;
}

export interface ComparedBuild {
  name: string;
  info: BuildInfo | null;
  active: boolean;
  incomplete: boolean;
  tests: TestCounts | null;
  passRate: number | null;
}

/** `GET /v1/builds/comparison` (the Hub's `BuildComparison`). */
export interface BuildComparison {
  baseline: ComparedBuild;
  current: ComparedBuild;
  observedAt: string;
  warnings: string[];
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
  /** Parts of the changes above, never added to them. */
  subcounts: {
    addedFailed: number;
    newlySkipped: number;
    newlyNotRun: number;
    otherIncomparable: number;
  };
  matched: {
    keys: number;
    baselinePassed: number;
    currentPassed: number;
    baselinePassRate: number | null;
    currentPassRate: number | null;
    passRateChange: number | null;
  };
  matching: number;
  rows: ComparisonRow[];
  next: string | null;
}

export const rowKey = (r: Pick<ComparisonRow, 'testCase' | 'variant'>): string =>
  `${r.testCase}\u0000${r.variant}`;

/**
 * Where a row is listed. The Hub sorts the rows so that each section is one unbroken run of them,
 * over every page; the list draws a heading where the section changes and never sorts again.
 */
export type Section = 'attention' | 'coverage' | 'improvements' | 'rest';

export const SECTION_TITLES: Record<Section, string> = {
  attention: 'Needs attention',
  coverage: 'Coverage changes',
  improvements: 'Improvements',
  rest: 'Everything else',
};

export function sectionOf(r: Pick<ComparisonRow, 'change' | 'after'>): Section {
  switch (r.change) {
    case 'new_failure':
    case 'still_failing':
      return 'attention';
    case 'added':
      return r.after?.status === 'failed' ? 'attention' : 'rest';
    case 'not_observed':
    case 'incomparable':
      return 'coverage';
    case 'recovered':
      return 'improvements';
    default:
      return 'rest';
  }
}

const hadVerdict = (v: ComparedVerdict | null): boolean =>
  v?.status === 'passed' || v?.status === 'failed';

/** What happened to a test, in two or three words. */
export function changeWord(r: ComparisonRow): string {
  switch (r.change) {
    case 'new_failure':
      return 'New failure';
    case 'still_failing':
      return 'Still failing';
    case 'recovered':
      return 'Recovered';
    case 'still_passing':
      return 'Still passing';
    case 'added':
      return r.after?.status === 'failed' ? 'Added, failing' : 'Added';
    case 'not_observed':
      return 'Not observed';
    default:
      // As the Hub counts them: only from a verdict is a skip new.
      if (hadVerdict(r.before) && r.after?.status === 'skipped') return 'Newly skipped';
      if (hadVerdict(r.before) && r.after?.status === 'not_run') return 'Newly not run';
      return 'No verdict to compare';
  }
}

/** The non-zero counts of each section, in the list's order. Views of the changes, so no totals. */
export function changeSummary(
  c: Pick<BuildComparison, 'changes' | 'subcounts'>,
): { section: Section; parts: { word: string; count: number; tone: Tone }[] }[] {
  const { changes, subcounts } = c;
  const of = (
    section: Section,
    parts: [word: string, count: number, tone: Tone][],
  ): ReturnType<typeof changeSummary>[number] => ({
    section,
    parts: parts
      .filter(([, count]) => count > 0)
      .map(([word, count, tone]) => ({ word, count, tone })),
  });
  return [
    of('attention', [
      [changes.newFailure === 1 ? 'new failure' : 'new failures', changes.newFailure, 'error'],
      ['added and failing', subcounts.addedFailed, 'error'],
      ['still failing', changes.stillFailing, 'error'],
    ]),
    of('coverage', [
      ['not observed', changes.notObserved, 'off'],
      ['newly skipped', subcounts.newlySkipped, 'off'],
      ['newly not run', subcounts.newlyNotRun, 'warn'],
      ['with no verdict to compare', subcounts.otherIncomparable, 'off'],
    ]),
    of('improvements', [['recovered', changes.recovered, 'ok']]),
    of('rest', [
      ['added', changes.added - subcounts.addedFailed, 'off'],
      ['still passing', changes.stillPassing, 'ok'],
    ]),
  ].filter((s) => s.parts.length > 0);
}

/** The list's filter: the seven changes the Hub filters by, each with its count. */
export function changeOptions(c: Pick<BuildComparison, 'keys' | 'changes'>): [string, string][] {
  const n = (word: string, count: number) => `${word} (${count.toLocaleString()})`;
  return [
    ['', n('All', c.keys)],
    ['new_failure', n('New failures', c.changes.newFailure)],
    ['still_failing', n('Still failing', c.changes.stillFailing)],
    ['added', n('Added', c.changes.added)],
    ['not_observed', n('Not observed', c.changes.notObserved)],
    ['incomparable', n('No verdict to compare', c.changes.incomparable)],
    ['recovered', n('Recovered', c.changes.recovered)],
    ['still_passing', n('Still passing', c.changes.stillPassing)],
  ];
}

/** A rate as a percentage; never rounded to 0% or 100% when it is not one. */
export function percent(rate: number): string {
  const p = rate * 100;
  if (p > 0 && p < 0.1) return 'under 0.1%';
  if (p < 100 && p > 99.9) return '99.9%';
  return `${Number(p.toFixed(1))}%`;
}

/** The two pass rates over the tests with a verdict in both builds, or that there are none. */
export function matchedWords(m: BuildComparison['matched']): string {
  const { baselinePassRate: from, currentPassRate: to } = m;
  if (m.keys === 0 || from === null || to === null) return 'No test has a verdict in both builds';
  const tests = m.keys === 1 ? '1 test has' : `${m.keys.toLocaleString()} tests have`;
  const points = Number(Math.abs((to - from) * 100).toFixed(1));
  const by = points === 0 ? 'under 0.1 points' : points === 1 ? '1 point' : `${points} points`;
  const moved =
    m.baselinePassed === m.currentPassed ? 'no change' : `${to > from ? 'up' : 'down'} ${by}`;
  return `${tests} a verdict in both: ${percent(from)} passed before, ${percent(to)} now (${moved})`;
}

/** What to know of a build before reading its side; it can be both. */
export function buildNotes(b: Pick<ComparedBuild, 'active' | 'incomplete'>): string[] {
  return [
    ...(b.active ? ['Still running, so its results will change'] : []),
    ...(b.incomplete
      ? ['Incomplete: some tests have no verdict, or some sessions reported no test']
      : []),
  ];
}

const WARNINGS: Record<string, string> = {
  unknown_repository:
    'At least one of the builds does not say its repository, so tests with the same id may not be the same test.',
  different_repository:
    'The builds are of different repositories, so tests with the same id may not be the same test.',
  baseline_no_tests: 'The baseline has no test results. Its report may not have arrived.',
  current_no_tests: 'This build has no test results. Its report may not have arrived.',
};

/** The Hub's warnings as sentences; one this dashboard does not know is left out. */
export const warningWords = (warnings: string[]): string[] =>
  warnings.flatMap((w) => (Object.prototype.hasOwnProperty.call(WARNINGS, w) ? WARNINGS[w] : []));

export type Refusal =
  /** The baseline is dropped: the Hub does not say which build it cannot find. */
  | { kind: 'unavailable' }
  | { kind: 'older_hub' }
  | { kind: 'different_repository' }
  /** Another baseline may do. */
  | { kind: 'other_baseline'; message: string }
  | { kind: 'retry'; message: string };

/** What a comparison that was not answered asks of the viewer. */
export function refusalOf(err: {
  status?: number;
  code?: string;
  detail?: string;
  message: string;
}): Refusal {
  if (err.status === 404) {
    // An older Hub has no such route, and says so in its own words.
    return { kind: err.code === 'unknown_build' ? 'unavailable' : 'older_hub' };
  }
  if (err.code === 'different_repository') return { kind: 'different_repository' };
  if (err.code === 'ambiguous_build') {
    return {
      kind: 'other_baseline',
      message: 'Several builds share one of these names, so their tests cannot be told apart.',
    };
  }
  if (err.code === 'same_build') {
    return { kind: 'other_baseline', message: 'A build cannot be compared with itself.' };
  }
  if (err.status === 503) {
    return { kind: 'retry', message: 'The comparison could not be read in time. Try again.' };
  }
  return { kind: 'retry', message: err.detail ?? err.message };
}

/**
 * Whether the attempts just read are the ones a row was classified by. A late report may change a
 * verdict under the same attempt, so its id alone does not say.
 */
export function sameAsRow(side: ComparedVerdict | null, v: TestVariant | null): boolean {
  const newest = v?.attempts[v.attempts.length - 1];
  if (!side || !v || !newest) return !side && !newest;
  return (
    newest.id === side.attemptId &&
    newest.attempt === side.attempt &&
    v.status === side.status &&
    v.flaky === side.flaky
  );
}
