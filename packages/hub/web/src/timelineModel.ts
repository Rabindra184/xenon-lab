/**
 * How a session's timeline reads: which `test` entries start a test and which end one, which
 * entry is the session's verdict, and where a moment falls in the timeline and the recording.
 * Pure (no React) so the Hub's mocha can test it: test/dashboard/web-timeline.spec.ts.
 */
import type { TimelineEntry } from './types';

/** The names `xenon: endTest` gives a test's end entry. */
export const TEST_VERDICTS = ['passed', 'failed', 'skipped'] as const;
type TestVerdict = (typeof TEST_VERDICTS)[number];

const isTestVerdict = (name: string): name is TestVerdict =>
  (TEST_VERDICTS as readonly string[]).includes(name);

export interface TestEntryLabel {
  phase: 'start' | 'end';
  testCase: string | null;
  suite: string | null;
  verdict: TestVerdict | null;
}

/**
 * Every `test` entry as a test's start or end, keyed by entry id. A start is named by the test's
 * id; an end by its verdict. A verdict word is an end only while a test is open, so a test whose
 * id is literally `failed` still reads as a start. A start while one is open replaces it, as
 * `xenon: startTest` closes the open test.
 */
export function testEntryLabels(entries: TimelineEntry[]): Map<string, TestEntryLabel> {
  const labels = new Map<string, TestEntryLabel>();
  let open: { testCase: string; suite: string | null } | null = null;
  const inOrder = entries.filter((e) => e.kind === 'test').sort((a, b) => a.seq - b.seq);
  for (const e of inOrder) {
    if (open && isTestVerdict(e.name)) {
      labels.set(e.id, {
        phase: 'end',
        testCase: open.testCase,
        suite: open.suite,
        verdict: e.name,
      });
      open = null;
    } else {
      open = { testCase: e.name, suite: e.detail };
      labels.set(e.id, { phase: 'start', testCase: e.name, suite: e.detail, verdict: null });
    }
  }
  return labels;
}

/** The session's own verdict (`xenon: setSessionStatus`); a test's end or a note never is. */
export const isVerdictEntry = (e: TimelineEntry): boolean =>
  e.kind === 'status' && (e.name === 'passed' || e.name === 'failed');

/**
 * The index of the first entry at or after a moment; the last entry when the moment is after
 * them all; -1 with no moment or no entries.
 */
export function entryIndexAt(entries: TimelineEntry[], at: string | null): number {
  if (!at || entries.length === 0) return -1;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return -1;
  const index = entries.findIndex((e) => Date.parse(e.at) >= t);
  return index === -1 ? entries.length - 1 : index;
}

/**
 * The recording part that shows a moment (the last one starting at or before it, else the first)
 * and the moment's offset into it in seconds, never below 0; null when there is no part.
 */
export function partAt(
  parts: { startedAt: string }[],
  at: string,
): { index: number; offset: number } | null {
  if (parts.length === 0) return null;
  const t = Date.parse(at);
  let index = 0;
  parts.forEach((p, i) => {
    if (Date.parse(p.startedAt) <= t) index = i;
  });
  const offset = Math.max(0, (t - Date.parse(parts[index]!.startedAt)) / 1000);
  return { index, offset };
}

/** The levels a test's own log line may carry (`xenon: debug`, `level`). */
export const TEST_LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type TestLogLevel = (typeof TEST_LOG_LEVELS)[number];

/** A line the test wrote with `xenon: debug`. */
export interface TestLogLine {
  entry: TimelineEntry;
  /** Null for a line that named no level (and every line from before levels). */
  level: TestLogLevel | null;
  /** The test open when it was written (`xenon: startTest`), if any. */
  testCase: string | null;
}

const isTestLogNote = (e: TimelineEntry) => e.kind === 'note' && e.name === 'debug';

const levelOf = (e: TimelineEntry): TestLogLevel | null =>
  (TEST_LOG_LEVELS as readonly string[]).includes(e.detail ?? '')
    ? (e.detail as TestLogLevel)
    : null;

/**
 * Whether an entry belongs on the timeline among the commands. A test's `debug` and `info` lines
 * are its log, read in the Logs tab; its warnings, errors and lines naming no level (as every
 * line did before levels) stay on the timeline too.
 */
export const onTimeline = (e: TimelineEntry): boolean =>
  !isTestLogNote(e) || !(levelOf(e) === 'debug' || levelOf(e) === 'info');

/** Every line the test wrote, in order, each with its level and the test it was written in. */
export function testLogLines(entries: TimelineEntry[]): TestLogLine[] {
  const labels = testEntryLabels(entries);
  const lines: TestLogLine[] = [];
  let open: string | null = null;
  for (const e of [...entries].sort((a, b) => a.seq - b.seq)) {
    const label = labels.get(e.id);
    if (label) open = label.phase === 'start' ? label.testCase : null;
    else if (isTestLogNote(e) && e.message) {
      lines.push({ entry: e, level: levelOf(e), testCase: open });
    }
  }
  return lines;
}
