// CPU and memory of one Appium session (docs/adr/0035): what the Node sampled every 2 s, one chart
// per figure on the Hub's clock, with the session's peak limit and its first failed command.

import { Fragment, useEffect, useState } from 'react';
import { EmptyState, FieldError, Skeleton, Status, StatusDot, type StateTone } from '../primitives';
import { fetchSessionMetrics } from '../api';
import type {
  MetricPoint,
  PerfMetric,
  PerformanceCheck,
  PerformanceVerdict,
  SessionMetrics,
} from '../types';
import { CARD, sectionHead } from './SessionEvidence';

const POLL_MS = 3_000;

type Unit = '%' | 'MB';

type Series = {
  key: PerfMetric;
  label: string;
  unit: Unit;
  color: string;
};

// The app's own figures first: they are what a test changes.
const SERIES: Series[] = [
  { key: 'appCpu', label: 'App CPU', unit: '%', color: 'var(--chart-1)' },
  { key: 'appMemMb', label: 'App memory', unit: 'MB', color: 'var(--chart-2)' },
  { key: 'deviceCpu', label: 'Device CPU', unit: '%', color: 'var(--chart-1)' },
  { key: 'deviceMemMb', label: 'Device memory', unit: 'MB', color: 'var(--chart-2)' },
];

const fmt = (v: number, unit: Unit) =>
  unit === '%'
    ? `${v.toFixed(1)}%`
    : v >= 1024
      ? `${(v / 1024).toFixed(2)} GB`
      : `${Math.round(v)} MB`;

/** An axis tick: whole numbers, so the gutter stays narrow. */
const tickText = (v: number, unit: Unit) =>
  unit === '%' ? `${v}%` : v >= 1024 ? `${+(v / 1024).toFixed(1)} GB` : `${v} MB`;

const pad = (n: number) => String(n).padStart(2, '0');

/** Time since the first sample, `m:ss` (or `h:mm:ss`). */
const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};

/** The smallest of 1, 2, 2.5 and 5 times a power of ten that is at least `raw`. */
const niceStep = (raw: number) => {
  const base = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((f) => f * base).find((s) => s >= raw) ?? 10 * base;
};

/**
 * Ticks from zero to at least `top`: 0/50/100 for a share, else about three round steps (whole
 * gigabytes once memory passes 1 GB, so no tick reads 3.9 GB).
 */
const yTicks = (top: number, unit: Unit) => {
  if (unit === '%' && top <= 100) return [0, 50, 100];
  const perGb = unit === 'MB' && top >= 1024 ? 1024 : 1;
  const step = niceStep(Math.max(top / perGb, 1) / 3) * perGb;
  const ticks = [0];
  while (ticks.length < 2 || ticks[ticks.length - 1]! < top)
    ticks.push(ticks[ticks.length - 1]! + step);
  return ticks;
};

const X_STEPS_S = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400];

/** At most five time ticks, so `m:ss` labels never collide at 375 px. */
const xTicks = (durationMs: number) => {
  const step = X_STEPS_S.find((s) => durationMs / 1000 / s <= 4) ?? 14_400;
  const ticks: number[] = [];
  for (let t = 0; t * 1000 <= durationMs; t += step) ticks.push(t * 1000);
  return ticks;
};

const VERDICT: Record<PerformanceVerdict['verdict'], { tone: StateTone; word: string } | null> = {
  none: null,
  pending: { tone: 'off', word: 'Judged when the session ends' },
  passed: { tone: 'ok', word: 'Within limits' },
  breached: { tone: 'warn', word: 'Over limit' },
  no_data: { tone: 'off', word: 'Not enough figures to judge' },
};
const METRIC_WORDS: Record<string, [string, Unit]> = {
  appCpu: ['App CPU', '%'],
  appMemMb: ['App memory', 'MB'],
  deviceCpu: ['Device CPU', '%'],
  deviceMemMb: ['Device memory', 'MB'],
};
const STAT_WORDS = { max: 'peak', avg: 'average', p95: '95th percentile' } as const;

/** Every limit the session set, with its figure once judged (before then, the limits alone). */
const limitsOf = (performance: PerformanceVerdict | null | undefined): PerformanceCheck[] => {
  if (!performance || performance.verdict === 'none') return [];
  return performance.checks.length
    ? performance.checks
    : Object.entries(performance.thresholds ?? {}).flatMap(([metric, stats]) =>
        Object.entries(stats ?? {}).map(([stat, limit]) => ({
          metric: metric as PerfMetric,
          stat: stat as PerformanceCheck['stat'],
          limit: limit as number,
          value: null,
          breached: false,
        })),
      );
};

// The plot's own coordinates; the SVG stretches to the card and strokes stay 1.75 px.
const W = 1000;
const H = 200;

function Chart({
  series,
  samples,
  origin,
  duration,
  limit,
  failAt,
  total,
}: {
  series: Series;
  samples: MetricPoint[];
  origin: number;
  duration: number;
  /** The session's peak limit on this figure: the only one a line of samples can be read against. */
  limit?: PerformanceCheck;
  failAt?: number;
  total?: number;
}) {
  const points = samples.flatMap((s) => {
    const v = s[series.key];
    return v === null ? [] : [{ t: s.t, v }];
  });
  if (points.length === 0) return null;
  const { unit } = series;
  const latest = points[points.length - 1]!.v;
  const peakAt = points.reduce((a, b) => (b.v > a.v ? b : a));
  const avg = points.reduce((a, b) => a + b.v, 0) / points.length;

  const ticks = yTicks(Math.max(peakAt.v, limit?.limit ?? 0), unit);
  const top = ticks[ticks.length - 1]!;
  const xAt = (t: number) => ((t - origin) / duration) * 100;
  const yAt = (v: number) => 100 - (v / top) * 100;

  // A missing sample (the app not running yet) breaks the line rather than bridging it.
  let d = '';
  let open = false;
  for (const s of samples) {
    const v = s[series.key];
    if (v === null) {
      open = false;
      continue;
    }
    const x = (xAt(s.t) / 100) * W;
    const y = (yAt(v) / 100) * H;
    d += open ? ` L${x.toFixed(1)},${y.toFixed(1)}` : ` M${x.toFixed(1)},${y.toFixed(1)} l0.01,0`;
    open = true;
  }

  const facts =
    `Peak ${fmt(peakAt.v, unit)} at ${clock(peakAt.t - origin)} · average ${fmt(avg, unit)} · latest ${fmt(latest, unit)}` +
    (total ? ` of ${fmt(total, 'MB')}` : '');
  const failPct = failAt === undefined ? null : xAt(failAt);

  return (
    <div className={`${CARD} min-w-0 overflow-hidden px-4 pb-4 pt-3.5 sm:px-5`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h4 className="m-0 text-sm font-semibold leading-5 text-ink">{series.label}</h4>
        <span aria-hidden="true" className="flex items-center gap-3 text-xs text-text-muted">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3 rounded-full" style={{ background: series.color }} />
            This run
          </span>
          {limit && (
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 border-t border-dashed border-text-muted" />
              Peak limit
            </span>
          )}
        </span>
      </div>
      <p className="m-0 mt-0.5 text-[13px] leading-5 text-text-secondary tabnum">{facts}</p>

      <div
        role="img"
        aria-label={`${series.label} from 0:00 to ${clock(duration)}. ${facts}.${
          limit ? ` Peak limit ${fmt(limit.limit, unit)}.` : ''
        }${failPct !== null ? ` First failed command at ${clock(failAt! - origin)}.` : ''}`}
        className="mt-4 flex gap-2"
      >
        <div
          aria-hidden="true"
          className="relative h-40 w-14 shrink-0 text-right text-xs text-text-muted tabnum"
        >
          {ticks.map((t) => (
            <span
              key={t}
              className="absolute right-0 -translate-y-1/2 whitespace-nowrap"
              style={{ top: `${yAt(t)}%` }}
            >
              {tickText(t, unit)}
            </span>
          ))}
        </div>
        <div aria-hidden="true" className="min-w-0 flex-1">
          <div className="relative h-40">
            {ticks.map((t) => (
              <span
                key={t}
                className="absolute inset-x-0 border-t border-line"
                style={{ top: `${yAt(t)}%` }}
              />
            ))}
            {limit && (
              <>
                <span
                  className="absolute inset-x-0 border-t border-dashed border-text-muted"
                  style={{ top: `${yAt(limit.limit)}%` }}
                />
                <span
                  className="absolute right-0 -translate-y-full pb-0.5 text-xs text-text-muted tabnum"
                  style={{ top: `${yAt(limit.limit)}%` }}
                >
                  {fmt(limit.limit, unit)}
                </span>
              </>
            )}
            <svg
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
              className="absolute inset-0 h-full w-full overflow-visible"
            >
              <path
                d={d}
                fill="none"
                style={{ stroke: series.color }}
                strokeWidth={1.75}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {failPct !== null && (
              <>
                <span
                  className="absolute inset-y-0 w-px bg-state-error"
                  style={{ left: `${failPct}%` }}
                />
                <span
                  className={`absolute top-0 inline-flex items-center gap-1 whitespace-nowrap bg-raised text-xs text-state-error-text tabnum ${
                    failPct < 50 ? 'pl-1.5' : '-translate-x-full pr-1.5'
                  }`}
                  style={{ left: `${failPct}%` }}
                >
                  <StatusDot color="var(--state-error)" size={6} />
                  First failure · {clock(failAt! - origin)}
                </span>
              </>
            )}
          </div>
          <div className="relative mt-1.5 h-4 text-xs text-text-muted tabnum">
            {xTicks(duration).map((t) => {
              const pct = (t / duration) * 100;
              return (
                <span
                  key={t}
                  className={`absolute whitespace-nowrap ${
                    t === 0 ? '' : pct > 88 ? '-translate-x-full' : '-translate-x-1/2'
                  }`}
                  style={{ left: `${pct}%` }}
                >
                  {clock(t)}
                </span>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The session's `xenon:performanceThresholds` and how it did against each (docs/adr/0035). */
function Limits({ limits }: { limits: PerformanceCheck[] }) {
  if (limits.length === 0) return null;
  return (
    <div className={`${CARD} min-w-0 overflow-x-auto`}>
      <h4 className="m-0 px-4 pt-3.5 text-sm font-semibold leading-5 text-ink sm:px-5">Limits</h4>
      <table className="ds-table">
        <thead>
          <tr>
            <th scope="col">Figure</th>
            <th scope="col" className="num">
              Limit
            </th>
            <th scope="col" className="num">
              This session
            </th>
          </tr>
        </thead>
        <tbody>
          {limits.map((c) => {
            const [name, unit] = METRIC_WORDS[c.metric] ?? [c.metric, '%'];
            return (
              <tr key={`${c.metric}-${c.stat}`}>
                <td>
                  {name}, {STAT_WORDS[c.stat as keyof typeof STAT_WORDS] ?? c.stat}
                </td>
                <td className="num tabnum">{fmt(c.limit, unit)}</td>
                <td className="num tabnum">
                  {c.value === null ? (
                    '—'
                  ) : c.breached ? (
                    <Status tone="warn" size="sm">
                      {fmt(c.value, unit)} over
                    </Status>
                  ) : (
                    fmt(c.value, unit)
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function SessionPerformance({
  sessionId,
  running,
  failedAt,
}: {
  sessionId: string;
  running: boolean;
  /** When the session's first failed command ran (ISO); marked on every chart it falls within. */
  failedAt?: string;
}) {
  const [data, setData] = useState<SessionMetrics | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let last: SessionMetrics | null = null;
    const load = () => {
      const after = last?.samples.at(-1)?.t;
      fetchSessionMetrics(sessionId, after)
        .then((next) => {
          if (!live) return;
          // Polls ask only for what is new; the whole run is kept here.
          last = last
            ? {
                ...next,
                appId: next.appId ?? last.appId,
                performance: next.performance ?? last.performance ?? null,
                samples: [...last.samples, ...next.samples],
              }
            : next;
          setData(last);
          setFailure(null);
        })
        .catch((err) => {
          if (!live) return;
          // A legacy session has no request row: nothing to show, not an error.
          if ((err as { status?: number })?.status === 404) {
            setData(null);
            setFailure(null);
            return;
          }
          setFailure(err?.message ?? 'Could not load CPU and memory');
        });
    };
    load();
    const timer = running ? setInterval(load, POLL_MS) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [sessionId, running]);

  const samples = data?.samples ?? [];
  const total =
    [...samples].reverse().find((s) => s.deviceMemTotalMb !== null)?.deviceMemTotalMb ?? undefined;
  const intervalMs = data?.intervalMs ?? 2000;
  const limits = limitsOf(data?.performance);
  const verdict = data?.performance ? VERDICT[data.performance.verdict] : null;
  const shown = SERIES.filter((s) => samples.some((p) => p[s.key] !== null));

  // Times count from the first sample (the Hub's clock); a failure after the last one widens the
  // run so its marker still lands, one before the first is left off.
  const origin = samples[0]?.t ?? 0;
  const lastT = samples[samples.length - 1]?.t ?? 0;
  const failMs = failedAt ? Date.parse(failedAt) : NaN;
  const failAt =
    Number.isFinite(failMs) && samples.length > 0 && failMs >= origin ? failMs : undefined;
  const duration = Math.max(
    (failAt !== undefined ? Math.max(lastT, failAt) : lastT) - origin,
    intervalMs,
  );

  // The heading's verdict line: the Hub's verdict, then the peak of each kind of figure.
  const peakOf = (key: PerfMetric) => {
    const values = samples.map((s) => s[key]).filter((v): v is number => v !== null);
    return values.length ? Math.max(...values) : null;
  };
  const cpu = shown.find((s) => s.unit === '%');
  const mem = shown.find((s) => s.unit === 'MB');
  const line = [
    verdict && (
      <Status key="v" tone={verdict.tone}>
        {verdict.word}
      </Status>
    ),
    cpu && (
      <span key="c">
        {cpu.label} peak {fmt(peakOf(cpu.key)!, '%')}
      </span>
    ),
    mem && (
      <span key="m">
        {mem.label} peak {fmt(peakOf(mem.key)!, 'MB')}
      </span>
    ),
    samples.length > 0 && (
      <span key="n">
        {samples.length} {samples.length === 1 ? 'sample' : 'samples'}
      </span>
    ),
  ].filter(Boolean);

  const caption = [
    limits.length > 0 &&
      `Limits: ${limits
        .map((c) => {
          const [name, unit] = METRIC_WORDS[c.metric] ?? [c.metric, '%'];
          return `${name} ${STAT_WORDS[c.stat as keyof typeof STAT_WORDS] ?? c.stat} ${fmt(c.limit, unit)}`;
        })
        .join(', ')}`,
    samples.length > 0 &&
      `Sampled every ${Math.round(intervalMs / 1000)} s, times from the first sample`,
  ].filter((s): s is string => !!s);

  const note =
    line.length > 0 || caption.length > 0 || data?.appId ? (
      <>
        {line.length > 0 && (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-text-secondary">
            {line.map((item, i) => (
              <Fragment key={i}>
                {i > 0 && (
                  <span aria-hidden="true" className="text-text-muted">
                    ·
                  </span>
                )}
                {item}
              </Fragment>
            ))}
          </span>
        )}
        {(caption.length > 0 || data?.appId) && (
          <span className="mt-1 block text-xs leading-4 text-text-muted">
            {data?.appId && (
              <>
                <span className="mono">{data.appId}</span>
                {caption.length > 0 ? ' · ' : ''}
              </>
            )}
            {caption.join(' · ')}
          </span>
        )}
      </>
    ) : undefined;

  const limitFor = (key: PerfMetric) =>
    limits.find((c) => c.metric === key && c.stat === 'max') ?? undefined;

  return (
    <section aria-label="Performance">
      {sectionHead('Performance', note)}
      {failure && <FieldError>{failure}</FieldError>}
      {!data && !failure && <Skeleton height={20} />}
      {data && samples.length === 0 && (
        <div className={CARD}>
          <EmptyState
            compact
            title={running ? 'Waiting for the first samples' : 'No CPU or memory was sampled'}
            note={
              running
                ? 'The first samples arrive about 10 seconds into the session.'
                : 'The Node samples sessions it lists session.metrics for, unless the session turned it off (xenon:metrics).'
            }
          />
        </div>
      )}
      {samples.length > 0 && (
        <div className="flex flex-col gap-4">
          {shown.map((s) => (
            <Chart
              key={s.key}
              series={s}
              samples={samples}
              origin={origin}
              duration={duration}
              limit={limitFor(s.key)}
              failAt={failAt}
              total={s.key === 'deviceMemMb' ? total : undefined}
            />
          ))}
          <p className="m-0 text-xs leading-4 text-text-muted">
            CPU is a share of the whole device; app figures need the app&apos;s process to be
            running.
            {data!.platform === 'ios' && !data!.series.appCpu
              ? ' iPhones report app figures only when the session names its app (appium:bundleId).'
              : ''}
          </p>
        </div>
      )}
      {limits.length > 0 && (
        <div className={samples.length > 0 ? 'mt-4' : 'mt-3'}>
          <Limits limits={limits} />
        </div>
      )}
    </section>
  );
}
