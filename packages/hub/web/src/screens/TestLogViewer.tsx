// The test's own log: every line it wrote with `xenon: debug`, read from the session's timeline,
// with a search and a level filter, each line's time, level and the test it was written in.

import { sessionClock } from '../sessionClock';
import { useMemo, useState } from 'react';
import { Btn, IconCopy, Input, IconSearch } from '../primitives';
import { copyWithToast } from '../toast';
import { onTimeline, type TestLogLevel, type TestLogLine } from '../timelineModel';

type Filter = 'all' | 'warn' | 'error';

const LEVEL_WORD: Record<TestLogLevel, string> = {
  debug: 'Debug',
  info: 'Info',
  warn: 'Warn',
  error: 'Error',
};
const LEVEL_COLOR: Partial<Record<TestLogLevel, string>> = {
  warn: 'var(--state-warn-text)',
  error: 'var(--state-error-text)',
};

const offset = (at: string, start: number) => sessionClock(at, start);

/** A line as text, to paste into a ticket. */
const asText = (l: TestLogLine, start: number) =>
  [
    offset(l.entry.at, start),
    l.level ? LEVEL_WORD[l.level].toUpperCase() : null,
    l.testCase ? `[${l.testCase}]` : null,
    l.entry.message,
  ]
    .filter(Boolean)
    .join(' ');

export function TestLogViewer({
  lines,
  start,
  onShowInTimeline,
}: {
  lines: TestLogLine[];
  /** The session's first entry, which every time is counted from (as on the timeline). */
  start: number;
  onShowInTimeline: (entryId: string) => void;
}) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const needle = q.trim().toLowerCase();
  const shown = useMemo(
    () =>
      lines.filter(
        (l) =>
          (filter === 'all' || l.level === 'error' || (filter === 'warn' && l.level === 'warn')) &&
          (!needle ||
            (l.entry.message ?? '').toLowerCase().includes(needle) ||
            (l.testCase ?? '').toLowerCase().includes(needle)),
      ),
    [lines, filter, needle],
  );
  const counts = useMemo(
    () => ({
      warn: lines.filter((l) => l.level === 'warn').length,
      error: lines.filter((l) => l.level === 'error').length,
    }),
    [lines],
  );
  // The test's name on every line only says something when lines come from several tests.
  const anyTest = new Set(lines.map((l) => l.testCase).filter(Boolean)).size > 1;

  const segment = (key: Filter, label: string) => (
    <button
      key={key}
      type="button"
      aria-pressed={filter === key}
      onClick={() => setFilter(key)}
      className={`h-7 px-2.5 rounded text-[13px] whitespace-nowrap transition-colors duration-150 ease-out ${
        filter === key ? 'bg-raised text-ink font-medium' : 'text-text-secondary hover:text-ink'
      }`}
      style={filter === key ? { boxShadow: '0 0 0 1px var(--line-control)' } : undefined}
    >
      {label}
    </button>
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <div style={{ width: 260, maxWidth: '100%' }}>
          <Input
            placeholder="Search the test log…"
            icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        {counts.warn + counts.error > 0 && (
          <div
            role="group"
            aria-label="Level"
            className="inline-flex items-center gap-0.5 rounded-control border border-line bg-inset p-0.5"
          >
            {segment('all', `All ${lines.length.toLocaleString()}`)}
            {segment(
              'warn',
              `Warnings and errors ${(counts.warn + counts.error).toLocaleString()}`,
            )}
            {segment('error', `Errors ${counts.error.toLocaleString()}`)}
          </div>
        )}
        {/* The level filter's All counts the lines; a count here only when a search narrows. */}
        {q.trim() && (
          <span className="text-xs leading-4 text-text-muted tabnum">
            {`${shown.length.toLocaleString()} of ${lines.length.toLocaleString()}`}
          </span>
        )}
        <Btn
          variant="outline"
          size="sm"
          className="ml-auto"
          icon={<IconCopy size={14} />}
          disabled={shown.length === 0}
          title="Copy the lines shown, as filtered"
          onClick={() =>
            void copyWithToast(
              shown.map((l) => asText(l, start)).join('\n'),
              `${shown.length.toLocaleString()} ${shown.length === 1 ? 'line' : 'lines'}`,
            )
          }
        >
          Copy
        </Btn>
      </div>
      <div
        role="log"
        aria-label="Test log lines"
        tabIndex={0}
        className="overflow-auto rounded-card bg-inset"
        style={{ maxHeight: 480, padding: '8px 0' }}
      >
        {shown.length === 0 ? (
          <p className="m-0 px-3 py-2 text-[13px] text-text-muted">No line matches.</p>
        ) : (
          shown.map((l) => {
            const color = l.level ? LEVEL_COLOR[l.level] : undefined;
            return (
              // The level word carries the colour; the message stays ink, so a run of warnings
              // never turns the log orange or red.
              <div
                key={l.entry.id}
                className="group flex items-baseline gap-3 py-0.5 pr-3 text-xs leading-[18px]"
              >
                <span className="mono tabnum w-16 flex-none text-right text-text-muted">
                  {offset(l.entry.at, start)}
                </span>
                <span
                  className="w-10 flex-none font-medium"
                  style={{ color: color ?? 'var(--text-muted)' }}
                >
                  {l.level ? LEVEL_WORD[l.level] : ''}
                </span>
                {anyTest && (
                  <span
                    className="mono hidden w-40 flex-none truncate text-text-muted sm:inline"
                    title={l.testCase ?? undefined}
                  >
                    {l.testCase ?? ''}
                  </span>
                )}
                <span className="mono min-w-0 flex-1 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                  {l.entry.message}
                </span>
                {/* Debug and info lines live here only; the rest also have a timeline row (on a phone the
                    message needs the width). */}
                {onTimeline(l.entry) && (
                  <button
                    type="button"
                    onClick={() => onShowInTimeline(l.entry.id)}
                    className="hidden flex-none text-text-muted hover:text-ink hover:underline sm:inline [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    Timeline
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
