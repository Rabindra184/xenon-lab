import { expect } from 'chai';
import {
  entryIndexAt,
  isVerdictEntry,
  onTimeline,
  partAt,
  testEntryLabels,
  testLogLines,
} from '../../web/src/timelineModel';
import type { TimelineEntry } from '../../web/src/types';

const T0 = Date.parse('2026-12-07T10:00:00.000Z');

const entry = (
  seq: number,
  kind: TimelineEntry['kind'],
  name: string,
  detail: string | null = null,
  atMinute = 0,
): TimelineEntry => ({
  id: `e${seq}`,
  seq,
  kind,
  at: new Date(T0 + atMinute * 60_000).toISOString(),
  durationMs: 0,
  method: null,
  path: null,
  name,
  detail,
  status: kind === 'command' ? 200 : null,
  error: null,
  message: null,
  screenshotArtifactId: null,
  correlation: {
    appiumSessionId: null,
    tunnelId: null,
    tunnelRequestId: null,
    clientRequestId: null,
  },
});

describe('Session timeline test entries and moments (timelineModel.ts)', () => {
  it('reads a test entry as a start and the next verdict-named one as its end, with its id', () => {
    const labels = testEntryLabels([
      entry(0, 'test', 'Login#signsIn', 'Login'),
      entry(1, 'command', 'click'),
      entry(2, 'test', 'passed'),
    ]);
    expect(labels.get('e0')).to.deep.equal({
      phase: 'start',
      testCase: 'Login#signsIn',
      suite: 'Login',
      verdict: null,
    });
    expect(labels.get('e2')).to.deep.equal({
      phase: 'end',
      testCase: 'Login#signsIn',
      suite: 'Login',
      verdict: 'passed',
    });
    expect(labels.has('e1')).to.equal(false);
  });

  it('reads a test named like a verdict as a start when no test is open', () => {
    const labels = testEntryLabels([entry(0, 'test', 'failed'), entry(1, 'test', 'skipped')]);
    expect(labels.get('e0')).to.include({ phase: 'start', testCase: 'failed', verdict: null });
    expect(labels.get('e1')).to.include({ phase: 'end', testCase: 'failed', verdict: 'skipped' });
  });

  it('gives an end to the newest of two starts', () => {
    const labels = testEntryLabels([
      entry(0, 'test', 'A#one'),
      entry(1, 'test', 'B#two'),
      entry(2, 'test', 'failed'),
    ]);
    expect(labels.get('e2')).to.include({ phase: 'end', testCase: 'B#two', verdict: 'failed' });
  });

  it('walks entries in seq order whatever order they arrive in', () => {
    const labels = testEntryLabels([entry(1, 'test', 'passed'), entry(0, 'test', 'Login#signsIn')]);
    expect(labels.get('e0')).to.include({ phase: 'start', testCase: 'Login#signsIn' });
    expect(labels.get('e1')).to.include({ phase: 'end', testCase: 'Login#signsIn' });
  });

  it('never reads a note, or a test end, as the session verdict', () => {
    expect(isVerdictEntry(entry(0, 'note', 'failed'))).to.equal(false);
    expect(isVerdictEntry(entry(0, 'test', 'failed'))).to.equal(false);
    expect(isVerdictEntry(entry(0, 'status', 'failed'))).to.equal(true);
    expect(isVerdictEntry(entry(0, 'status', 'session ended'))).to.equal(false);
  });

  it('points a moment at the first entry at or after it', () => {
    const list = [
      entry(0, 'command', 'a', null, 0),
      entry(1, 'command', 'b', null, 2),
      entry(2, 'command', 'c', null, 4),
    ];
    const iso = (m: number) => new Date(T0 + m * 60_000).toISOString();
    expect(entryIndexAt(list, iso(1))).to.equal(1);
    expect(entryIndexAt(list, iso(2))).to.equal(1);
    expect(entryIndexAt(list, iso(-1))).to.equal(0);
    expect(entryIndexAt(list, iso(9))).to.equal(2);
    expect(entryIndexAt(list, null)).to.equal(-1);
    expect(entryIndexAt([], iso(1))).to.equal(-1);
  });

  it('finds the recording part and offset that show a moment', () => {
    const parts = [
      { startedAt: '2026-12-01T10:00:00.000Z' },
      { startedAt: '2026-12-01T10:05:00.000Z' },
    ];
    expect(partAt(parts, '2026-12-01T10:01:30.000Z')).to.deep.equal({ index: 0, offset: 90 });
    expect(partAt(parts, '2026-12-01T10:06:00.000Z')).to.deep.equal({ index: 1, offset: 60 });
    expect(partAt(parts, '2026-12-01T09:59:00.000Z')).to.deep.equal({ index: 0, offset: 0 });
    expect(partAt([], '2026-12-01T10:00:00.000Z')).to.equal(null);
  });

  const note = (seq: number, level: string | null, message: string | null = `line ${seq}`) => ({
    ...entry(seq, 'note', 'debug', level),
    message,
  });

  it("lists the test's own lines with their level and the test open when each was written", () => {
    const entries = [
      note(1, null),
      entry(2, 'test', 'login', 'Auth'),
      note(3, 'debug'),
      entry(4, 'command', 'click'),
      note(5, 'error'),
      entry(6, 'test', 'passed'),
      note(7, 'loud'),
      note(8, 'info', null),
    ];
    expect(testLogLines(entries).map((l) => [l.entry.seq, l.level, l.testCase])).to.deep.equal([
      [1, null, null],
      [3, 'debug', 'login'],
      [5, 'error', 'login'],
      // A level the Hub never writes reads as none; a note with no text is no line.
      [7, null, null],
    ]);
  });

  it('keeps debug and info lines off the timeline, and everything else on it', () => {
    expect(onTimeline(note(1, 'debug'))).to.equal(false);
    expect(onTimeline(note(2, 'info'))).to.equal(false);
    expect(onTimeline(note(3, 'warn'))).to.equal(true);
    expect(onTimeline(note(4, 'error'))).to.equal(true);
    expect(onTimeline(note(5, null))).to.equal(true);
    expect(onTimeline(entry(6, 'command', 'click', 'info'))).to.equal(true);
    expect(onTimeline({ ...entry(7, 'note', 'other', 'debug') })).to.equal(true);
  });
});
