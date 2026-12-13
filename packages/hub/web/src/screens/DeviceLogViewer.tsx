// A session's device log, or its Appium log, on the page (docs/adr/0026): its end, read through the Hub, with a
// search, a level filter and, on Android, the lines around the first failed command, which is
// usually where the bug is.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Btn, FieldError, IconCopy, Input, IconSearch, Skeleton } from '../primitives';
import { copyWithToast } from '../toast';
import { fetchDeviceLog } from '../api';
import type { DeviceLogTail } from '../api';
import { formatSize } from './SessionEvidence';

type Level = 'all' | 'warn' | 'error';
type Sev = 'error' | 'warn' | 'other';

/** How many lines are drawn at once; the rest are a search away. */
const SHOWN = 2_000;
/** "Near the failure": from this long before the first failed command to a little after. */
const BEFORE_MS = 10_000;
const AFTER_MS = 5_000;
const isNear = (at: number | null, failAt: number) =>
  at !== null && at >= failAt - BEFORE_MS && at <= failAt + AFTER_MS;

// `adb logcat -v threadtime -v year -v UTC`: `2026-11-27 18:55:41.804 +0000  1722 23805 D Tag: …`
const LOGCAT = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) \+0000\s+\d+\s+\d+ ([VDIWEFA]) /;

interface Line {
  n: number;
  text: string;
  sev: Sev;
  /** Milliseconds since the epoch, when the line carries a full UTC time (Android). */
  at: number | null;
}

function parse(text: string): Line[] {
  return text.split('\n').flatMap((raw, i) => {
    if (!raw) return [];
    const m = LOGCAT.exec(raw);
    let sev: Sev = 'other';
    let at: number | null = null;
    if (m) {
      at = Date.parse(`${m[1].replace(' ', 'T')}Z`);
      sev = 'EFA'.includes(m[2]) ? 'error' : m[2] === 'W' ? 'warn' : 'other';
    } else if (
      /<(Error|Fault)>|\bFATAL\b|\bCRASH|\bERROR\b|\bException\b|\[HTTP\] <-- .* [45]\d\d /i.test(
        raw,
      )
    ) {
      // An iPhone's syslog (`<Error>`, `<Fault>`), Appium's failed replies and errors, and
      // anything else that says it crashed.
      sev = 'error';
    } else if (/<Warning>|\bWARN(ING)?\b/.test(raw)) {
      sev = 'warn';
    }
    return [{ n: i + 1, text: raw, sev, at }];
  });
}

const SEV_COLOR: Record<Sev, string | undefined> = {
  error: 'var(--state-error-text)',
  warn: 'var(--state-warn-text)',
  other: undefined,
};

export function DeviceLogViewer({
  artifactId,
  failedAt,
}: {
  artifactId: string;
  /** When the first command failed (ISO time), for "Near the failure". */
  failedAt?: string;
}) {
  const [tail, setTail] = useState<DeviceLogTail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [level, setLevel] = useState<Level>('all');
  const [near, setNear] = useState(false);

  useEffect(() => {
    let live = true;
    fetchDeviceLog(artifactId)
      .then((t) => live && setTail(t))
      .catch((e) => live && setError(e?.message ?? 'Could not read the device log'));
    return () => {
      live = false;
    };
  }, [artifactId]);

  const lines = useMemo(() => (tail ? parse(tail.text) : []), [tail]);
  const failAt = failedAt ? Date.parse(failedAt) : NaN;
  // Only offered when the log's lines carry times and some fall near the failure.
  const canNear = Number.isFinite(failAt) && lines.some((l) => isNear(l.at, failAt));

  const matching = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return lines.filter(
      (l) =>
        (level === 'all' || (level === 'error' ? l.sev === 'error' : l.sev !== 'other')) &&
        (!near || isNear(l.at, failAt)) &&
        (!needle || l.text.toLowerCase().includes(needle)),
    );
  }, [lines, q, level, near, failAt]);
  const shown = matching.slice(-SHOWN);
  // The first error in the "Near the failure" window: the line a tester looks for first.
  // Only with a failure time and timed lines (Android); never a guess on a log without times.
  const firstError = useMemo(
    () =>
      Number.isFinite(failAt)
        ? lines.find((l) => l.sev === 'error' && isNear(l.at, failAt))?.n
        : undefined,
    [lines, failAt],
  );
  const copyShown = () =>
    void copyWithToast(
      shown.map((l) => l.text).join('\n'),
      `${shown.length.toLocaleString()} ${shown.length === 1 ? 'line' : 'lines'}`,
    );
  // The end is where a failure usually is: the view opens there, and again after each filter.
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length, q, level, near, tail]);
  const counts = useMemo(
    () => ({
      error: lines.filter((l) => l.sev === 'error').length,
      warn: lines.filter((l) => l.sev === 'warn').length,
    }),
    [lines],
  );

  if (error) return <FieldError>{error}</FieldError>;
  if (!tail) return <Skeleton height={160} />;

  const segment = (key: Level, label: string) => (
    <button
      key={key}
      type="button"
      aria-pressed={level === key}
      onClick={() => setLevel(key)}
      className={`h-7 px-2.5 rounded text-[13px] whitespace-nowrap transition-colors duration-150 ease-out ${
        level === key ? 'bg-raised text-ink font-medium' : 'text-text-secondary hover:text-ink'
      }`}
      style={level === key ? { boxShadow: '0 0 0 1px var(--line-control)' } : undefined}
    >
      {label}
    </button>
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 flex-wrap">
        <div style={{ width: 260, maxWidth: '100%' }}>
          <Input
            placeholder="Search the log…"
            icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <div
          role="group"
          aria-label="Level"
          className="inline-flex items-center gap-0.5 p-0.5 rounded-control border border-line bg-inset"
        >
          {segment('all', `All ${lines.length.toLocaleString()}`)}
          {segment('warn', `Warnings and errors ${(counts.warn + counts.error).toLocaleString()}`)}
          {segment('error', `Errors ${counts.error.toLocaleString()}`)}
        </div>
        {/* Finding on the left, acting on the right; the level filter's All already counts the
            lines, so a count is said only when it adds something (a cut, or a search). */}
        <div className="ml-auto flex items-center gap-2">
          {canNear && (
            <Btn
              variant="outline"
              size="sm"
              active={near}
              aria-pressed={near}
              onClick={() => setNear((v) => !v)}
              title="Only the lines from 10 s before the first failed command to 5 s after it"
            >
              Near the failure
            </Btn>
          )}
          <Btn
            variant="outline"
            size="sm"
            icon={<IconCopy size={14} />}
            disabled={shown.length === 0}
            title="Copy the lines shown, as filtered"
            onClick={copyShown}
          >
            Copy
          </Btn>
        </div>
      </div>
      {(matching.length > SHOWN ||
        tail.from > 0 ||
        (q.trim() && matching.length < lines.length)) && (
        <p className="m-0 text-xs leading-4 text-text-muted tabnum">
          {matching.length > SHOWN
            ? `Last ${SHOWN.toLocaleString()} of ${matching.length.toLocaleString()} matching lines`
            : `${matching.length.toLocaleString()} matching ${matching.length === 1 ? 'line' : 'lines'}`}
          {tail.from > 0 &&
            ` · the last ${formatSize(tail.size - tail.from)} of ${formatSize(tail.size)}; download for all of it`}
        </p>
      )}
      <div
        ref={box}
        role="log"
        aria-label="Device log lines"
        tabIndex={0}
        className="mono overflow-auto rounded-card bg-inset"
        style={{ maxHeight: 480, fontSize: 12, lineHeight: '18px', padding: '8px 0' }}
      >
        {shown.length === 0 ? (
          <div className="px-3 py-2 text-text-muted" style={{ fontFamily: 'inherit' }}>
            No lines match.
          </div>
        ) : (
          shown.map((l) => (
            <div
              key={l.n}
              className={`flex gap-4 pr-4 ${l.n === firstError ? 'ds-edge bg-raised font-medium' : ''}`}
              data-tone={l.n === firstError ? 'error' : undefined}
              title={l.n === firstError ? 'The first error near the failed command' : undefined}
            >
              {/* The line's number in what was read: a long log's last part counts from its cut. */}
              <span
                aria-hidden="true"
                className="tabnum w-12 flex-none select-none text-right text-text-muted"
              >
                {l.n}
              </span>
              <span
                className="min-w-0 whitespace-pre-wrap"
                style={{
                  wordBreak: 'break-word',
                  color: SEV_COLOR[l.sev] ?? 'var(--text-secondary)',
                }}
              >
                {l.text}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
