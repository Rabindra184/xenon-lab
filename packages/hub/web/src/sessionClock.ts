// One clock for a session's page: minutes and seconds since the session began, the way a
// recording's player reads (`1:36`). Every tab says a moment this way, so one event never shows
// as three different times; the wall-clock time goes in a tooltip (`wallTime`).

/** `m:ss` (or `h:mm:ss`) from the session's start to `at`; never negative. */
export function sessionClock(at: number | string, start: number): string {
  const t = typeof at === 'string' ? Date.parse(at) : at;
  if (!Number.isFinite(t) || !Number.isFinite(start)) return '—';
  const s = Math.max(0, Math.floor((t - start) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The wall-clock time of `at`, for a tooltip beside a session clock. */
export function wallTime(at: number | string): string {
  const t = typeof at === 'string' ? Date.parse(at) : at;
  return Number.isFinite(t) ? new Date(t).toLocaleTimeString() : '';
}
