// The organisation's session history on the v1 API (EXE-012, EXE-019): the Sessions page with its
// totals, filters and export, and the Builds page, which groups sessions by `xenon:build`.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  Btn,
  CountTabs,
  CountWord,
  STATE_COLOR,
  StatusDot,
  EmptyState,
  FieldError,
  IconBuilds,
  IconChevDown,
  IconChevUp,
  IconCompare,
  IconCopy,
  IconDownload,
  IconSearch,
  IconSessions,
  IconVideo,
  Input,
  LoadError,
  Panel,
  Platform as PlatformBadge,
  Skeleton,
  Status,
  StatusBadge,
} from '../primitives';
import type { CountChip, StateTone } from '../primitives';
import { Page, sectionStyle } from './Account';
import { FilterPill, stickyTh } from './Sessions';
import { SessionEvidence } from './SessionEvidence';
import { Player } from './RecordingPlayer';
import { PerformanceTrend } from './PerformanceTrend';
import { BuildSource } from './BuildSource';
import { TestsList } from './BuildTests';
import { BuildInsights } from './BuildInsights';
import {
  downloadRuns,
  fetchFailedRuns,
  fetchRecentManualSessions,
  fetchRunPage,
  fetchRunSummary,
  fetchV1Build,
  fetchV1Builds,
  keepSession,
} from '../api';
import type { BuildSummary, RecentManualSession, RunFilter, RunSession, RunSummary } from '../api';
import type { V1Session } from '../types';
import { buildKey, padDays } from '../runModel';
import { testCountParts } from '../testResultsModel';
import { deletedIn, failureWords, manualStatus } from '../manualSessionModel';
import { formatDur, relTime } from '../format';
import type { InsightsPlace } from '../routing';
import { toast } from '../toast';

type Period = '24h' | '7d' | '30d' | 'all';
const PERIODS: [Period, string][] = [
  ['24h', 'Last 24 hours'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['all', 'All time'],
];
const PERIOD_MS: Record<Exclude<Period, 'all'>, number> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};
const PERIOD_WORDS: Record<Exclude<Period, 'all'>, string> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
};
const sinceOf = (p: Period): string | undefined =>
  p === 'all' ? undefined : new Date(Date.now() - PERIOD_MS[p]).toISOString();

/** One line, cut with an ellipsis: the full text goes in the element's title. */
const truncate: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};
/** Build names are often a commit hash: past this they are cut, so they never take the row. */
const BUILD_NAME_MAX = 180;

const STATUS_OPTIONS: [string, string][] = [
  ['', 'All'],
  ['passed', 'Passed'],
  ['failed', 'Failed'],
  ['running', 'Running'],
  ['other', 'No verdict'],
];
const STATUS_CHIP_TONE: Record<string, StateTone | undefined> = {
  passed: 'ok',
  failed: 'error',
  running: 'busy',
  other: 'off',
};

/** Test runs by default: a manual session (take control) is listed only once its tester kept it. */
type Origin = NonNullable<RunFilter['origin']>;
const ORIGIN_OPTIONS: [Origin, string][] = [
  ['test', 'Tests'],
  ['manual', 'Manual'],
  ['all', 'All'],
];

const BUILD_TONE: Record<BuildSummary['status'], { tone: StateTone; label: string }> = {
  running: { tone: 'busy', label: 'Running' },
  failed: { tone: 'error', label: 'Failed' },
  passed: { tone: 'ok', label: 'Passed' },
  other: { tone: 'off', label: 'No verdict' },
};

/** The legacy path's statuses read as the v1 ones (the Hub buckets them the same way). */
const statusWord = (status: string): string =>
  ({ success: 'passed', passed: 'passed', ended: 'passed', error: 'failed', timeout: 'failed' })[
    status
  ] ?? status;

const titleOf = (s: RunSession) => s.name ?? s.id.slice(0, 8);
const rate = (passed: number, failed: number) =>
  passed + failed > 0 ? Math.round((passed / (passed + failed)) * 100) : null;

// ───────── Results panel ─────────

const sentence = (code: string) => {
  const t = code.replace(/_/g, ' ').toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/**
 * Sessions per UTC day as one stacked bar each, failed on top of passed, with a legend: the one
 * day chart of the Sessions and Builds pages. `daily` already has every day of the period.
 */
function DayChart({ daily }: { daily: { day: string; passed: number; failed: number }[] }) {
  const maxDay = Math.max(1, ...daily.map((d) => d.passed + d.failed));
  const every = Math.max(1, Math.ceil(daily.length / 8));
  return (
    <div>
      <div
        role="img"
        aria-label="Sessions per day, passed and failed"
        className="flex h-24 items-end gap-1.5"
      >
        {daily.map((d) => {
          const total = d.passed + d.failed;
          return (
            <div
              key={d.day}
              className="flex h-full min-w-0 flex-1 flex-col justify-end"
              title={`${d.day}: ${total ? `${d.passed} passed, ${d.failed} failed` : 'no finished sessions'}`}
            >
              {total ? (
                <div
                  className="flex flex-col overflow-hidden rounded-[3px]"
                  style={{ height: `${(total / maxDay) * 100}%`, minHeight: 3 }}
                >
                  <div
                    style={{
                      height: `${(d.failed / total) * 100}%`,
                      minHeight: d.failed ? 2 : 0,
                      background: 'var(--state-error)',
                    }}
                  />
                  <div className="flex-1" style={{ background: 'var(--line-strong)' }} />
                </div>
              ) : (
                // An empty day keeps its place on the axis without reading as a value.
                <div className="h-px w-full bg-line" />
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex gap-1.5">
        {daily.map((d, i) => (
          <div
            key={d.day}
            className="min-w-0 flex-1 whitespace-nowrap text-center text-xs text-text-muted"
          >
            {i % every === 0
              ? new Date(`${d.day}T00:00:00Z`).toLocaleDateString(undefined, {
                  day: 'numeric',
                  month: 'short',
                  timeZone: 'UTC',
                })
              : ''}
          </div>
        ))}
      </div>
      <div className="mt-2 flex gap-4 text-xs text-text-muted">
        <span className="inline-flex items-center gap-1.5">
          <span
            style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--line-strong)' }}
          />
          Passed
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--state-error)' }}
          />
          Failed
        </span>
        <span className="ml-auto">Days in UTC</span>
      </div>
    </div>
  );
}

/** A change in pass rate as words, in the state's text colour when it moved. */
function DeltaWords({ delta, periodWords }: { delta: number; periodWords: string }) {
  return (
    <span
      style={{
        color:
          delta === 0 ? undefined : delta > 0 ? 'var(--state-ok-text)' : 'var(--state-error-text)',
      }}
    >
      {delta === 0
        ? `no change on the ${periodWords} before`
        : `${delta > 0 ? 'up' : 'down'} ${Math.abs(delta)} points on the ${periodWords} before`}
    </span>
  );
}

/**
 * The verdict at the end of the count tabs: the pass rate as one figure, and one caption with
 * what it is made of, its change on the period before and the median length.
 */
function PassRateLine({
  summary,
  periodWords,
  noun = 'passed',
}: {
  summary: RunSummary | null;
  periodWords: string | null;
  /** What the rate is of: "passed" on Sessions, "of sessions passed" on Builds. */
  noun?: string;
}) {
  if (!summary) return <Skeleton width={200} height={36} />;
  const { current, previous } = summary;
  const now = rate(current.passed, current.failed);
  const before = previous ? rate(previous.passed, previous.failed) : null;
  const delta = now !== null && before !== null && periodWords ? now - before : null;
  const finished = current.passed + current.failed;
  return (
    <div className="min-w-0">
      <div className="text-sm leading-5">
        <span className="tabnum font-semibold text-ink">{now === null ? '—' : `${now}%`}</span>{' '}
        <span className="text-text-secondary">{noun}</span>
      </div>
      <div className="tabnum text-xs leading-4 text-text-muted">
        {finished > 0
          ? `${current.passed.toLocaleString()} passed of ${finished.toLocaleString()} finished`
          : 'No finished sessions'}
        {delta !== null && periodWords && (
          <>
            , <DeltaWords delta={delta} periodWords={periodWords} />
          </>
        )}
        {current.medianDurationMs !== null && `, median ${formatDur(current.medianDurationMs)}`}
      </div>
    </div>
  );
}

/** Opens and closes a page's chart, remembered in this browser under `key`. */
function useRemembered(key: string): [boolean, (v: boolean) => void] {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  });
  const set = (v: boolean) => {
    setOpen(v);
    try {
      localStorage.setItem(key, v ? '1' : '0');
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  };
  return [open, set];
}

/** The button that opens a list's day chart; hidden until there is a day to draw. */
function ChartToggle({
  open,
  onToggle,
  label,
}: {
  open: boolean;
  onToggle: (v: boolean) => void;
  label: string;
}) {
  return (
    <Btn
      size="sm"
      icon={open ? <IconChevUp size={14} /> : <IconChevDown size={14} />}
      aria-expanded={open}
      onClick={() => onToggle(!open)}
    >
      {open ? 'Hide days' : label}
    </Btn>
  );
}

/**
 * Behind the chart toggle: finished sessions per day as stacked bars and, where a click can
 * filter by them, the commonest reasons sessions failed.
 */
function DaysPanel({
  summary,
  since,
  onReason,
}: {
  summary: RunSummary;
  /** Start of the period, so the chart has a bar for every day of it. */
  since: string | undefined;
  onReason?: (category: string) => void;
}) {
  const { daily, failureCategories, current } = summary;
  const maxReason = Math.max(1, ...failureCategories.map((c) => c.count));
  return (
    <section
      aria-label="Sessions by day"
      className={`grid grid-cols-1 border-b border-line ${onReason ? 'lg:grid-cols-[minmax(0,1fr)_320px]' : ''}`}
    >
      <figure className="m-0 min-w-0 p-4">
        <figcaption className="mb-3 text-[14px] font-semibold leading-5 tracking-[-0.14px] text-ink">
          Finished sessions by day
        </figcaption>
        <DayChart daily={padDays(daily ?? [], since, Date.now())} />
      </figure>
      {onReason && (
        <div className="min-w-0 border-t border-line lg:border-t-0 lg:border-l">
          <div className="px-4 pt-4 pb-2 text-[14px] font-semibold leading-5 tracking-[-0.14px]">
            Top failure reasons
          </div>
          {failureCategories.length === 0 ? (
            <p className="m-0 px-4 pb-4 text-sm text-text-muted">
              {current.failed === 0
                ? 'Nothing failed in this range.'
                : 'No failure has a category yet.'}
            </p>
          ) : (
            <ul className="m-0 list-none px-2 pb-3">
              {failureCategories.map((c) => (
                <li key={c.category}>
                  <button
                    type="button"
                    onClick={() => onReason(c.category)}
                    title={`Show sessions that failed with ${sentence(c.category).toLowerCase()}`}
                    className="flex w-full flex-col gap-1.5 rounded-control px-2 py-2 text-left transition-colors duration-150 hover:bg-inset"
                  >
                    <span className="flex w-full items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-medium text-ink">
                        {sentence(c.category)}
                      </span>
                      <span className="tabnum font-medium">{c.count}</span>
                    </span>
                    <span className="h-1 w-full overflow-hidden bg-inset">
                      <span
                        className="block h-full"
                        style={{
                          width: `${(c.count / maxReason) * 100}%`,
                          background: 'var(--state-error)',
                        }}
                      />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * The failure reasons as one-click filters, in the toolbar while failed sessions are shown: the
 * chosen one pressed, a second click clears it.
 */
function ReasonFilters({
  reasons,
  value,
  onChange,
}: {
  reasons: { category: string; count: number }[];
  value: string | null;
  onChange: (category: string | null) => void;
}) {
  // The summary names its five commonest reasons: a chosen one that left them (another period, a
  // search) stays as a button, or the list would be filtered with nothing saying so.
  if (value && !reasons.some((c) => c.category === value)) {
    reasons = [...reasons, { category: value, count: 0 }];
  }
  if (reasons.length === 0) return null;
  return (
    <div
      role="group"
      aria-label="Failed with"
      className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5"
    >
      <span className="text-[13px] text-text-muted">Failed with</span>
      {reasons.map((c) => {
        const on = value === c.category;
        return (
          <Btn
            key={c.category}
            size="sm"
            aria-pressed={on}
            active={on}
            title={
              on
                ? 'Show every failed session again'
                : `Show the sessions that failed with ${sentence(c.category).toLowerCase()}`
            }
            onClick={() => onChange(on ? null : c.category)}
          >
            {sentence(c.category)}
            <span className="tabnum font-normal text-text-muted">{c.count}</span>
          </Btn>
        );
      })}
    </div>
  );
}

// ───────── Session table ─────────

/** A session row's result edge; a manual session has no result, so an ended one has none. */
function rowTone(s: RunSession): StateTone | undefined {
  const manual = manualStatus(s);
  if (manual === 'Running') return 'busy';
  if (manual === 'Ended') return undefined;
  return STATUS_CHIP_TONE[statusWord(s.status)];
}

/** What a failed test session failed with; null for anything else (a manual session's end too). */
function failureOf(s: RunSession): { category: string | null; reason: string | null } | null {
  if (s.origin === 'manual' || statusWord(s.status) !== 'failed') return null;
  if (!s.failureCategory && !s.failureReason) return null;
  return { category: s.failureCategory, reason: s.failureReason };
}

/**
 * The Failure column: the filed category as words, and the reason under it in two lines at most
 * (the whole reason on hover), so a failed row says why without opening it.
 */
function FailureCell({ session }: { session: RunSession }) {
  const f = failureOf(session);
  if (!f) return null;
  return (
    <div className="min-w-0" title={f.reason ?? undefined}>
      {f.category && (
        <div className="truncate text-[13px] font-medium leading-5 text-ink">
          {sentence(f.category)}
        </div>
      )}
      {f.reason && (
        <div
          className="text-xs leading-4 text-text-secondary"
          style={{
            display: '-webkit-box',
            WebkitBoxOrient: 'vertical',
            WebkitLineClamp: f.category ? 1 : 2,
            overflow: 'hidden',
            overflowWrap: 'anywhere',
          }}
        >
          {f.reason}
        </div>
      )}
    </div>
  );
}

/** Loads the filtered sessions a page at a time; `filter` or `refresh` changing starts over. */
function useRunPages(filter: RunFilter, refresh = 0) {
  const [sessions, setSessions] = useState<RunSession[]>([]);
  const [next, setNext] = useState<{ before: string; beforeId: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const call = useRef(0);
  const key = JSON.stringify(filter);

  const load = useCallback(
    async (cursor: { before: string; beforeId: string } | null) => {
      const mine = ++call.current;
      setLoading(true);
      try {
        const page = await fetchRunPage(JSON.parse(key), cursor);
        if (mine !== call.current) return;
        setSessions((prev) => (cursor ? [...prev, ...page.sessions] : page.sessions));
        setNext(page.next);
        setError(null);
      } catch (err) {
        if (mine === call.current) setError(err as Error);
      } finally {
        if (mine === call.current) setLoading(false);
      }
    },
    [key],
  );

  useEffect(() => {
    setSessions([]);
    void load(null);
  }, [load, refresh]);

  return {
    sessions,
    loading,
    error,
    more: next ? () => load(next) : null,
    reload: () => load(null),
  };
}

/**
 * The session a link names, when it is not among the loaded rows: one search by its id (the list's
 * `q` matches ids, and leaves out sessions hidden from the caller), keeping the exact match only.
 */
function useLinkedRun(id: string | null, loaded: RunSession[], loading: boolean) {
  const [found, setFound] = useState<{ id: string; session: RunSession | null } | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const onPage = id !== null && loaded.some((s) => s.id === id);
  // Each opening is its own try: a lookup that failed says nothing of the next one.
  useEffect(() => setFailedId(null), [id]);
  useEffect(() => {
    if (!id || onPage || loading || found?.id === id) return;
    let live = true;
    // Any origin: a link may name a kept manual session while the list shows tests.
    fetchRunPage({ q: id, origin: 'all' }, null, 20)
      .then((page) => {
        if (live) setFound({ id, session: page.sessions.find((s) => s.id === id) ?? null });
      })
      .catch(() => {
        // Unreachable is not "not there": leave the id in place and show no panel.
        if (live) setFailedId(id);
      });
    return () => {
      live = false;
    };
  }, [id, onPage, loading, found?.id]);
  const mine = id !== null && found?.id === id;
  return {
    session: mine ? found.session : null,
    missing: mine && !onPage && found.session === null,
    unreachable: id !== null && !onPage && !mine && failedId === id,
  };
}

/** How often an open running session's row is read again, to notice its end. */
const OPEN_RUNNING_POLL_MS = 5_000;

/**
 * The open session as it is now: the list is read once, so a running session's row is read again
 * (by id, as a link's is) until it ends, and the newer copy is used for the panel and its row.
 * A list that has since been read again and holds the session ended wins.
 */
function useCurrentRun(open: RunSession | null): RunSession | null {
  const [fresh, setFresh] = useState<RunSession | null>(null);
  const current = open?.status === 'running' && fresh?.id === open.id ? fresh : open;
  const runningId = current?.status === 'running' ? current.id : null;
  useEffect(() => {
    if (!runningId) return;
    let live = true;
    const timer = setInterval(() => {
      // Nobody sees a hidden tab: the next tick after it shows again catches up.
      if (document.hidden) return;
      fetchRunPage({ q: runningId, origin: 'all' }, null, 20)
        .then((page) => {
          const row = page.sessions.find((s) => s.id === runningId);
          if (live && row) setFresh(row);
        })
        // A missed read is tried again at the next tick.
        .catch(() => {});
    }, OPEN_RUNNING_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [runningId]);
  return current;
}

function SessionTable({
  filter,
  onTag,
  onBuild,
  empty,
  hideBuild,
  stickyHeader,
  onInspect,
  openId: linkedId,
  openAt,
  onOpenChange,
  onUnreachable,
  refresh,
  listHidden,
}: {
  filter: RunFilter;
  /**
   * Keeps the list loaded but out of sight (another tab of the panel is showing); an open
   * session's evidence still shows.
   */
  listHidden?: boolean;
  /**
   * A moment to open the session's evidence at (a test's start): its timeline marks the entry
   * there and its recording starts there.
   */
  openAt?: string | null;
  /** Changing it loads the list again (a manual session was just kept). */
  refresh?: number;
  /** The session whose evidence is open, when the address bar holds it (`#/sessions/<id>`). */
  openId?: string | null;
  onOpenChange?: (id: string | null, opts?: { replace?: boolean }) => void;
  /** The open session is not on the page and could not be looked up (the Hub did not answer). */
  onUnreachable?: () => void;
  /** Opens the live inspector attached to a running session, read only (ADR-0042). */
  onInspect?: (session: V1Session) => void;
  /** Inside one build, its name on every row says nothing. */
  hideBuild?: boolean;
  /**
   * Header pinned to the page's scroll: only where the table has the page's width (Sessions).
   * In a narrower panel (a build's page) a long name widens the table past the panel, so it
   * keeps a sideways scroll of its own, and a scroll container is what a sticky cell sticks to.
   */
  stickyHeader?: boolean;
  onTag?: (tag: string) => void;
  onBuild?: (build: string) => void;
  empty: ReactNode;
}) {
  const th = stickyHeader ? stickyTh : undefined;
  const { sessions, loading, error, more } = useRunPages(filter, refresh);
  // An empty column is noise: Failure and Tags show only when a session on the page has one.
  const anyFailure = sessions.some((s) => failureOf(s) !== null);
  const anyTags = sessions.some((s) => s.tags.length > 0);
  const [ownOpenId, setOwnOpenId] = useState<string | null>(null);
  const linked = onOpenChange !== undefined;
  const openId = linked ? (linkedId ?? null) : ownOpenId;
  const setOpenId = (id: string | null) => (linked ? onOpenChange(id) : setOwnOpenId(id));
  // A linked session need not be on the loaded page (another period, filter or page): it is
  // looked up by id, through the same list and the same visibility.
  const linkedRun = useLinkedRun(linked ? openId : null, sessions, loading);
  const open = useCurrentRun(sessions.find((s) => s.id === openId) ?? linkedRun.session);
  // One this viewer cannot see, or that does not exist, shows the list without a panel, and the
  // address drops the id in place.
  useEffect(() => {
    if (linked && openId && linkedRun.missing) onOpenChange(null, { replace: true });
  }, [linked, openId, linkedRun.missing, onOpenChange]);
  useEffect(() => {
    if (linkedRun.unreachable) onUnreachable?.();
  }, [linkedRun.unreachable, onUnreachable]);
  const linkStyle: CSSProperties = {
    background: 'none',
    border: 0,
    padding: 0,
    font: 'inherit',
    cursor: 'pointer',
    textAlign: 'left',
    color: 'var(--text-primary)',
  };

  return (
    <>
      {open && (
        <SessionEvidence
          // A new moment on the same session opens it afresh there.
          key={`${open.id}@${openAt ?? ''}`}
          session={open}
          at={openAt}
          onClose={() => setOpenId(null)}
          recording={open.recording ? <Player session={open} startAt={openAt} /> : undefined}
          onInspect={onInspect}
        />
      )}
      <div hidden={listHidden}>
        {error && <LoadError error={error} />}
        {loading && sessions.length === 0 && (
          <div
            aria-busy="true"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
          >
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {!loading && !error && sessions.length === 0 && empty}
        {sessions.length > 0 && (
          // With a sticky header, no scroll container of its own: the header sticks to the page's
          // scroll at desktop width, and below 1280px tokens.css lets the table scroll sideways.
          <div style={stickyHeader ? undefined : { overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col" style={th}>
                    Session
                  </th>
                  <th scope="col" style={th}>
                    Status
                  </th>
                  {anyFailure && (
                    <th scope="col" className="hidden lg:table-cell" style={th}>
                      Failure
                    </th>
                  )}
                  {!hideBuild && (
                    <th scope="col" style={th}>
                      Build
                    </th>
                  )}
                  <th scope="col" style={th}>
                    Device
                  </th>
                  <th scope="col" style={th}>
                    Started
                  </th>
                  <th scope="col" className="num" style={th}>
                    Length
                  </th>
                  {anyTags && (
                    <th scope="col" style={th}>
                      Tags
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {sessions
                  .map((listed) => (open?.id === listed.id ? open : listed))
                  .map((s) => (
                    <tr
                      key={s.id}
                      data-tone={rowTone(s)}
                      style={openId === s.id ? { background: 'var(--surface-inset)' } : undefined}
                    >
                      <td style={{ maxWidth: 320 }}>
                        {/* One line: a long name is cut, never the recording mark pushed under it. */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <button
                            type="button"
                            onClick={() => setOpenId(s.id)}
                            className={s.name ? 'primary' : 'primary mono'}
                            title={s.name ? `Open ${s.name}` : s.id}
                            style={{ ...linkStyle, minWidth: 0, ...truncate }}
                          >
                            {titleOf(s)}
                          </button>
                          {s.origin === 'manual' && (
                            <span
                              title="Take control on the dashboard, kept by its tester"
                              style={{ flex: 'none', fontSize: 12, color: 'var(--text-muted)' }}
                            >
                              Manual
                            </span>
                          )}
                          {s.recording && (
                            <span
                              title="Recorded"
                              aria-label="Recorded"
                              role="img"
                              style={{
                                flex: 'none',
                                display: 'inline-flex',
                                color: 'var(--text-muted)',
                              }}
                            >
                              <IconVideo size={14} />
                            </span>
                          )}
                        </div>
                        {/* A failure has its own column on a wide screen; a manual session's end
                          reason, and a failure on a narrow one, stay under the name. */}
                        {s.failureReason && (
                          <div
                            title={s.failureReason}
                            className={failureOf(s) ? 'lg:hidden' : undefined}
                            style={{
                              fontSize: 12,
                              color: 'var(--text-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {s.failureReason}
                          </div>
                        )}
                      </td>
                      <td>
                        {manualStatus(s) === 'Running' ? (
                          <StatusBadge status="running" size="sm" />
                        ) : manualStatus(s) === 'Ended' ? (
                          // A manual session has no result: never passed or failed.
                          <Status tone="off" size="sm">
                            Ended
                          </Status>
                        ) : ['passed', 'failed', 'running'].includes(statusWord(s.status)) ? (
                          <StatusBadge status={statusWord(s.status)} size="sm" />
                        ) : (
                          <Status tone="off" size="sm">
                            <span title={s.status}>No verdict</span>
                          </Status>
                        )}
                        {s.performance === 'breached' && (
                          <div style={{ marginTop: 2 }}>
                            <Status tone="warn" size="sm">
                              <span title="Over its xenon:performanceThresholds">Over limit</span>
                            </Status>
                          </div>
                        )}
                      </td>
                      {anyFailure && (
                        <td className="hidden lg:table-cell" style={{ maxWidth: 300 }}>
                          <FailureCell session={s} />
                        </td>
                      )}
                      {!hideBuild && (
                        <td>
                          {s.build ? (
                            onBuild ? (
                              <button
                                type="button"
                                onClick={() => onBuild(s.build!)}
                                title={`Show build ${s.build}`}
                                style={{
                                  ...linkStyle,
                                  ...truncate,
                                  display: 'block',
                                  maxWidth: BUILD_NAME_MAX,
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {s.build}
                              </button>
                            ) : (
                              <span
                                title={s.build}
                                style={{
                                  ...truncate,
                                  display: 'block',
                                  maxWidth: BUILD_NAME_MAX,
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {s.build}
                              </span>
                            )
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>—</span>
                          )}
                        </td>
                      )}
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <PlatformBadge os={s.platform} size={14} />
                          <span style={{ whiteSpace: 'nowrap' }}>{s.deviceName ?? s.udid}</span>
                          {s.version && (
                            <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                              {s.version}
                            </span>
                          )}
                        </div>
                      </td>
                      <td
                        className="tabnum"
                        style={{ whiteSpace: 'nowrap' }}
                        title={new Date(s.startedAt).toLocaleString()}
                      >
                        {relTime(s.startedAt)}
                      </td>
                      <td className="num" style={{ whiteSpace: 'nowrap' }}>
                        {s.endedAt ? formatDur(s.endedAt - s.startedAt) : '—'}
                      </td>
                      {anyTags && (
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                            {s.tags.map((t) => (
                              <button
                                key={t}
                                type="button"
                                onClick={onTag ? () => onTag(t) : undefined}
                                disabled={!onTag}
                                title={onTag ? `Show sessions tagged ${t}` : undefined}
                                className="mono"
                                style={{
                                  fontSize: 12,
                                  lineHeight: '18px',
                                  padding: '0 6px',
                                  border: '1px solid var(--line)',
                                  borderRadius: 4,
                                  background: 'var(--surface-raised)',
                                  color: 'var(--text-secondary)',
                                  cursor: onTag ? 'pointer' : 'default',
                                }}
                              >
                                {t}
                              </button>
                            ))}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
        {more && (
          <div style={{ padding: 12, display: 'flex', justifyContent: 'center' }}>
            <Btn variant="secondary" size="md" onClick={more} disabled={loading}>
              {loading ? 'Loading…' : 'Show older sessions'}
            </Btn>
          </div>
        )}
      </div>
    </>
  );
}

/**
 * The summary of `filter`, refreshed (and at once when `refresh` changes); `null` asks for
 * nothing (and answers null).
 */
function useSummary(filter: RunFilter | null, refresh = 0): RunSummary | null {
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const key = JSON.stringify(filter);
  const shownKey = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    // A new filter clears the old figures; a refresh of the same one keeps them until it answers.
    if (shownKey.current !== key) setSummary(null);
    shownKey.current = key;
    if (key === 'null') return;
    const load = () =>
      fetchRunSummary(JSON.parse(key))
        .then((s) => live && setSummary(s))
        .catch(() => undefined);
    void load();
    // Running sessions finish while the page is open.
    const timer = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key, refresh]);
  return summary;
}

function ExportButtons({
  filter,
  onMessage,
}: {
  filter: RunFilter;
  onMessage: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (format: 'csv' | 'json') => {
    setBusy(true);
    try {
      const { truncated } = await downloadRuns(filter, format);
      onMessage(
        truncated
          ? 'Exported the newest 5,000 sessions; narrow the filters for the rest.'
          : `Exported as ${format.toUpperCase()}.`,
      );
    } catch (err: any) {
      onMessage(err?.message ?? 'The export failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    // One item in the toolbar, so CSV and JSON wrap together, never one without the other.
    <span style={{ display: 'inline-flex', gap: 4, flex: 'none' }}>
      <Btn
        variant="secondary"
        size="md"
        icon={<IconDownload size={16} />}
        disabled={busy}
        onClick={() => run('csv')}
      >
        Export CSV
      </Btn>
      <Btn variant="secondary" size="md" disabled={busy} onClick={() => run('json')}>
        JSON
      </Btn>
    </span>
  );
}

const toolbar: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  padding: 12,
  borderBottom: '1px solid var(--line)',
};

/** A removable filter the page set from a click (a tag, a build): word and value, and a cross. */
function ActiveFilter({
  label,
  value,
  onClear,
  plain,
}: {
  label: string;
  value: string;
  onClear: () => void;
  /** Words, not an identifier: not in mono. */
  plain?: boolean;
}) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        height: 32,
        padding: '0 4px 0 10px',
        border: '1px solid var(--line-strong)',
        borderRadius: 6,
        background: 'var(--surface-inset)',
        fontSize: 14,
      }}
    >
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span className={plain ? undefined : 'mono'} style={{ color: 'var(--text-primary)' }}>
        {value}
      </span>
      <Btn
        variant="ghost"
        size="sm"
        title={`Clear the ${label.toLowerCase()} filter`}
        onClick={onClear}
      >
        ×
      </Btn>
    </span>
  );
}

// ───────── Recent manual sessions ─────────

/**
 * The signed-in person's own take-control sessions they have not kept: listed nowhere else, and
 * deleted a grace period after they end. Nothing is shown when there are none.
 */
function RecentManual({ onKept }: { onKept: (s: RecentManualSession) => void }) {
  const [recent, setRecent] = useState<{
    sessions: RecentManualSession[];
    graceHours: number | null;
  } | null>(null);
  const [keeping, setKeeping] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Kept here: a list answer already on its way when Keep succeeded must not bring one back. */
  const keptIds = useRef(new Set<string>());

  const load = useCallback(
    () =>
      fetchRecentManualSessions()
        .then(setRecent)
        .catch(() => undefined),
    [],
  );
  useEffect(() => {
    void load();
    // Sessions end and time runs out while the page is open.
    const timer = setInterval(() => {
      setNow(Date.now());
      void load();
    }, 30_000);
    return () => clearInterval(timer);
  }, [load]);

  const unkept = recent?.sessions.filter((s) => !keptIds.current.has(s.id)) ?? [];
  if (!recent || unkept.length === 0) return null;

  const keep = async (s: RecentManualSession) => {
    setKeeping(s.id);
    setError(null);
    try {
      await keepSession(s.id);
      keptIds.current.add(s.id);
      // A new object, so the row goes at once.
      setRecent((r) => r && { ...r });
      onKept(s);
    } catch (err) {
      setError(failureWords(err, 'The session could not be kept'));
    } finally {
      setKeeping(null);
    }
  };

  return (
    <Panel
      noPad
      style={sectionStyle}
      title="Recent manual sessions"
      subtitle="Devices you took control of. Only you see these; keep one to add it to Sessions."
    >
      {error && (
        <div role="alert" style={{ padding: '8px 16px' }}>
          <FieldError>{error}</FieldError>
        </div>
      )}
      <ul className="m-0 list-none p-0">
        {unkept.map((s) => (
          <li
            key={s.id}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-4 py-2.5 last:border-b-0"
          >
            <div className="min-w-0 flex-1 basis-48">
              <div className="flex min-w-0 items-center gap-2">
                <PlatformBadge os={s.platform} size={14} />
                <span className="truncate text-sm text-ink" title={s.deviceName ?? s.udid}>
                  {s.deviceName ?? s.udid}
                </span>
                <span className="mono flex-none text-xs text-text-muted">{s.id.slice(0, 8)}</span>
              </div>
              <div className="text-xs leading-4 text-text-muted">
                {manualStatus(s) === 'Running' ? 'Running' : 'Ended'} · started{' '}
                <span title={new Date(s.startedAt).toLocaleString()}>{relTime(s.startedAt)}</span>
                {s.failureReason ? ` · ${s.failureReason}` : ''}
              </div>
            </div>
            <span className="tabnum whitespace-nowrap text-xs text-text-secondary">
              {deletedIn(s.purgeAt, now, recent.graceHours)}
            </span>
            <Btn
              variant="secondary"
              size="sm"
              disabled={keeping !== null}
              title="Keep this session in Sessions, with anything stored under it"
              onClick={() => void keep(s)}
            >
              {keeping === s.id ? 'Keeping…' : 'Keep'}
            </Btn>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

// ───────── Sessions page ─────────

export function SessionsPage({
  initialFilter,
  onOpenBuild,
  onInspect,
  openSession,
  onOpenSession,
}: {
  initialFilter?: { q?: string; build?: string };
  onOpenBuild?: (name: string) => void;
  /** The session whose evidence is open, from the address bar (`#/sessions/<id>`). */
  openSession?: string | null;
  onOpenSession?: (id: string | null, opts?: { replace?: boolean }) => void;
  /** Opens the live inspector attached to a running session, read only (ADR-0042). */
  onInspect?: (session: V1Session) => void;
}) {
  const [period, setPeriod] = useState<Period>(initialFilter?.build ? 'all' : '7d');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState(initialFilter?.q ?? '');
  const [q, setQ] = useState(initialFilter?.q ?? '');
  const [tag, setTag] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [recorded, setRecorded] = useState('');
  const [overLimit, setOverLimit] = useState(false);
  const [build, setBuild] = useState<string | null>(initialFilter?.build ?? null);
  const [origin, setOrigin] = useState<Origin>('test');
  const [message, setMessage] = useState<string | null>(null);
  /** Bumped when a manual session is kept, so the list shows it under Manual or All. */
  const [refresh, setRefresh] = useState(0);
  // `since` is taken when the period changes, not on every render.
  const [since, setSince] = useState(() => sinceOf(period));
  useEffect(() => setSince(sinceOf(period)), [period]);
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const unfiltered: RunFilter = {
    ...(q ? { q } : {}),
    ...(tag ? { tag } : {}),
    ...(category ? { category } : {}),
    ...(recorded ? { recorded: true } : {}),
    ...(overLimit ? { overLimit: true } : {}),
    ...(build ? { build } : {}),
    ...(since ? { since } : {}),
    // Tests is the Hub's default; the totals, the list and the export all follow this.
    ...(origin !== 'test' ? { origin } : {}),
  };
  const filter: RunFilter = {
    ...(status ? { status: status as RunFilter['status'] } : {}),
    ...unfiltered,
  };
  // The status buttons count every status, so their numbers come from the summary without one.
  // A kept manual session changes the counts under Manual and All.
  const all = useSummary(unfiltered, refresh);
  // With a reason chosen, the summary holds that reason alone; the filters still offer them all.
  const withoutReason: RunFilter = { ...unfiltered };
  delete withoutReason.category;
  const others = useSummary(category ? withoutReason : null, refresh);
  // Kept while a new summary loads, so a pressed reason does not blink out of the toolbar.
  const lastReasons = useRef<RunSummary['failureCategories']>([]);
  const reasonSource = category ? others : all;
  if (reasonSource) lastReasons.current = reasonSource.failureCategories;
  const reasons = lastReasons.current;
  const [daysOpen, setDaysOpen] = useRemembered('xenon.sessions.chartOpen');
  const tabs: CountChip[] = STATUS_OPTIONS.map(([key, label]) => ({
    key,
    label: key === '' ? 'All sessions' : label,
    tone: STATUS_CHIP_TONE[key],
    count: all
      ? {
          '': all.current.total,
          passed: all.current.passed,
          failed: all.current.failed,
          running: all.current.running,
          other: all.current.other,
        }[key]
      : undefined,
  }));
  const periodWords =
    period === 'all' || q || tag || category || recorded || overLimit || build
      ? null
      : PERIOD_WORDS[period];
  const overLimitCount = all?.current.overLimit ?? 0;

  return (
    <Page
      title="Sessions"
      subtitle="Every session your organisation ran, with its result and evidence"
      right={<ExportButtons filter={filter} onMessage={setMessage} />}
    >
      {message && (
        <div role="status" className="text-sm text-text-secondary">
          {message}
        </div>
      )}
      <PerformanceTrend filter={unfiltered} by="day" collapsible />
      <RecentManual
        onKept={(s) => {
          setRefresh((n) => n + 1);
          setMessage(
            `Kept the session on ${s.deviceName ?? s.udid}. It is listed under Origin: Manual.`,
          );
        }}
      />
      <Panel noPad style={sectionStyle}>
        <CountTabs
          label="Status"
          value={status}
          onChange={(key) => {
            setStatus(key);
            // A reason belongs to failed sessions; leaving them drops it.
            if (key !== 'failed') setCategory(null);
          }}
          options={tabs}
          controls="sessions-list"
          trailing={
            <>
              <PassRateLine summary={all} periodWords={periodWords} />
              {all && (all.daily?.length ?? 0) > 0 && (
                <ChartToggle open={daysOpen} onToggle={setDaysOpen} label="Sessions by day" />
              )}
            </>
          }
        />
        {daysOpen && all && (all.daily?.length ?? 0) > 0 && (
          <DaysPanel
            summary={all}
            since={since}
            // Under Failed the reasons are already the toolbar's filters.
            onReason={
              status === 'failed'
                ? undefined
                : (c) => {
                    setStatus('failed');
                    setCategory(c);
                  }
            }
          />
        )}
        <div style={toolbar}>
          <FilterPill
            label="period"
            value={period}
            setValue={(v) => setPeriod(v as Period)}
            options={PERIODS}
          />
          <FilterPill
            label="origin"
            value={origin}
            setValue={(v) => setOrigin(v as Origin)}
            options={ORIGIN_OPTIONS}
          />
          <FilterPill
            label="recording"
            value={recorded}
            setValue={setRecorded}
            options={[
              ['', 'Any recording'],
              ['true', 'Recorded'],
            ]}
          />
          {overLimit ? (
            <ActiveFilter
              label="Performance"
              value="Over limit"
              plain
              onClear={() => setOverLimit(false)}
            />
          ) : (
            overLimitCount > 0 && (
              <Btn
                size="md"
                icon={<StatusDot color={STATE_COLOR.warn} size={8} />}
                title="Show the sessions over their CPU or memory limits"
                onClick={() => setOverLimit(true)}
              >
                Over limit
                <span className="tabnum font-normal text-text-muted">
                  {overLimitCount.toLocaleString()}
                </span>
              </Btn>
            )
          )}
          {build && <ActiveFilter label="Build" value={build} onClear={() => setBuild(null)} />}
          {tag && <ActiveFilter label="Tag" value={tag} onClear={() => setTag(null)} />}
          <Input
            icon={<IconSearch size={14} />}
            placeholder="Search name, device, failure"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
          />
        </div>
        {status === 'failed' && (
          <ReasonFilters reasons={reasons} value={category} onChange={setCategory} />
        )}
        <div id="sessions-list">
          <SessionTable
            filter={filter}
            onTag={setTag}
            stickyHeader
            onBuild={onOpenBuild ?? setBuild}
            onInspect={onInspect}
            openId={openSession}
            onOpenChange={onOpenSession}
            refresh={refresh}
            empty={
              <EmptyState
                icon={IconSessions}
                title="No sessions match"
                note="Sessions appear here once they start. Change the period or clear a filter to see more."
              />
            }
          />
        </div>
      </Panel>
    </Page>
  );
}

// ───────── Builds page ─────────

/**
 * The list of builds, or the one the address names (`#/builds?name=`): opening and closing a
 * build is a history entry, so a build can be linked, reloaded and left with Back.
 */
export function BuildsPage({
  open,
  onOpenChange,
  insights,
  onInsightsChange,
}: {
  open: string | null;
  onOpenChange: (name: string | null, opts?: { replace?: boolean }) => void;
  /** The open build's comparison, when the address names one. */
  insights: InsightsPlace | null;
  onInsightsChange: (
    build: string,
    place: InsightsPlace | null,
    opts?: { replace?: boolean },
  ) => void;
}) {
  return open ? (
    <BuildView
      key={open}
      name={open}
      onBack={() => onOpenChange(null)}
      onMissing={() => onOpenChange(null, { replace: true })}
      insights={insights}
      onInsightsChange={(place, opts) => onInsightsChange(open, place, opts)}
    />
  ) : (
    <BuildList onOpen={onOpenChange} />
  );
}

/** Passed, failed and running sessions of `total`, as one bar. */
function ResultBar({
  passed,
  failed,
  running,
  total,
  className = 'h-1.5 w-28',
}: {
  passed: number;
  failed: number;
  running: number;
  total: number;
  className?: string;
}) {
  const pct = (n: number) => `${total ? (n / total) * 100 : 0}%`;
  return (
    <div
      role="img"
      aria-label={`${passed} passed, ${failed} failed, ${running} running of ${total}`}
      className={`flex gap-px overflow-hidden rounded-full bg-inset ${className}`}
    >
      <span style={{ width: pct(passed), background: 'var(--state-ok)' }} />
      <span style={{ width: pct(failed), background: 'var(--state-error)' }} />
      <span
        style={{
          width: pct(running),
          background: 'color-mix(in srgb, var(--state-busy) 50%, transparent)',
        }}
      />
    </div>
  );
}

/** First session to latest activity: what the Hub knows of how long a build took. */
const spanOf = (b: BuildSummary) => Date.parse(b.lastActivityAt) - Date.parse(b.startedAt);

function BuildList({ onOpen }: { onOpen: (name: string) => void }) {
  const [period, setPeriod] = useState<Period>('30d');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [chip, setChip] = useState('');
  const [builds, setBuilds] = useState<BuildSummary[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [chartOpen, setChartOpen] = useRemembered('xenon.builds.chartOpen');
  // `since` is taken when the period changes, not on every render: it keys the requests.
  const [since, setSince] = useState(() => sinceOf(period));
  useEffect(() => setSince(sinceOf(period)), [period]);
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => {
    let live = true;
    setBuilds(null);
    fetchV1Builds({ q: q || undefined, since })
      .then((b) => live && (setBuilds(b), setError(null)))
      .catch((err) => live && setError(err));
    return () => {
      live = false;
    };
  }, [q, since]);
  // The summary covers the period, not the search: it is the state of the lab, not of a query.
  const overview = useSummary(since ? { since } : {});

  const count = (st: string) =>
    builds ? (st ? builds.filter((b) => b.status === st).length : builds.length) : undefined;
  const tabs: CountChip[] = [
    { key: '', label: 'All builds', count: count('') },
    { key: 'failed', label: 'Failed', tone: 'error', count: count('failed') },
    { key: 'running', label: 'Running', tone: 'busy', count: count('running') },
    { key: 'passed', label: 'Passed', tone: 'ok', count: count('passed') },
    { key: 'other', label: 'No verdict', tone: 'off', count: count('other') },
  ];
  const rows = (builds ?? []).filter((b) => !chip || b.status === chip);
  const periodWords = period === 'all' ? null : PERIOD_WORDS[period];
  const hasDays = (overview?.daily?.length ?? 0) > 0;

  return (
    <Page
      title="Builds"
      subtitle={
        <>
          Sessions grouped by the <span className="mono text-[13px]">xenon:build</span> capability
        </>
      }
      right={
        <div className="flex flex-wrap items-center gap-2">
          <FilterPill
            label="period"
            value={period}
            setValue={(v) => setPeriod(v as Period)}
            options={PERIODS}
          />
          <ExportButtons filter={since ? { since } : {}} onMessage={setMessage} />
        </div>
      }
    >
      {message && (
        <div role="status" className="text-sm text-text-secondary">
          {message}
        </div>
      )}

      <Panel noPad style={sectionStyle}>
        <CountTabs
          label="Status"
          value={chip}
          onChange={setChip}
          options={tabs}
          controls="builds-list"
          trailing={
            <>
              <PassRateLine
                summary={overview}
                periodWords={periodWords}
                noun="of sessions passed"
              />
              {hasDays && (
                <ChartToggle open={chartOpen} onToggle={setChartOpen} label="Sessions by day" />
              )}
            </>
          }
        />
        {chartOpen && overview && hasDays && <DaysPanel summary={overview} since={since} />}
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <Input
            icon={<IconSearch size={14} />}
            placeholder="Search builds"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
          />
        </div>
        <div id="builds-list">
          {error && <LoadError error={error} />}
          {!builds && !error && (
            <div aria-busy="true" className="flex flex-col gap-3 p-4">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} height={20} />
              ))}
            </div>
          )}
          {builds && rows.length === 0 && (
            <EmptyState
              icon={IconBuilds}
              title={builds.length === 0 ? 'No builds' : 'No builds match'}
              note={
                builds.length === 0
                  ? "A session joins a build when it sets the capability xenon:build (or the plugin's xe:build). Change the period to see older builds."
                  : 'Try another status, widen the period, or clear the search.'
              }
            />
          )}
          {rows.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              {/* A phone shows the build, its status and its results; the rest joins as the panel widens. */}
              <table className="ds-table">
                <thead>
                  <tr>
                    <th scope="col">Build</th>
                    <th scope="col">Status</th>
                    <th scope="col">Sessions</th>
                    <th scope="col" className="num hidden md:table-cell">
                      Pass rate
                    </th>
                    <th scope="col" className="num hidden md:table-cell">
                      Duration
                    </th>
                    <th scope="col" className="hidden lg:table-cell">
                      Last activity
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((b) => {
                    const r = rate(b.passed, b.failed);
                    return (
                      <tr
                        key={buildKey(b)}
                        data-tone={BUILD_TONE[b.status].tone}
                        onClick={() => onOpen(b.name)}
                        style={{ cursor: 'pointer' }}
                      >
                        <td>
                          <button
                            type="button"
                            className="primary max-w-[180px] sm:max-w-[280px]"
                            title={b.name}
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpen(b.name);
                            }}
                            style={{
                              ...truncate,
                              display: 'block',
                              background: 'none',
                              border: 0,
                              padding: 0,
                              font: 'inherit',
                              cursor: 'pointer',
                              color: 'var(--text-primary)',
                              textAlign: 'left',
                            }}
                          >
                            {b.name}
                          </button>
                          <div
                            className="text-xs leading-4 text-text-muted"
                            title={new Date(b.startedAt).toLocaleString()}
                          >
                            Started {relTime(Date.parse(b.startedAt))}
                          </div>
                        </td>
                        <td>
                          <Status tone={BUILD_TONE[b.status].tone} size="sm">
                            {BUILD_TONE[b.status].label}
                          </Status>
                        </td>
                        <td>
                          <div className="flex items-center gap-3">
                            <ResultBar {...b} className="hidden h-1.5 w-28 sm:flex" />
                            <span className="tabnum whitespace-nowrap text-xs text-text-muted">
                              <span className="text-text-secondary">{b.passed}</span>/{b.total}
                              {b.failed > 0 && (
                                <span
                                  className="ml-1.5"
                                  style={{ color: 'var(--state-error-text)' }}
                                >
                                  {b.failed} failed
                                </span>
                              )}
                            </span>
                          </div>
                        </td>
                        <td
                          className="num tabnum hidden md:table-cell"
                          style={
                            r !== null && r < 90 ? { color: 'var(--state-error-text)' } : undefined
                          }
                        >
                          {r === null ? '—' : `${r}%`}
                        </td>
                        <td
                          className="num tabnum hidden md:table-cell"
                          title="From the first session's start to the latest activity"
                        >
                          {formatDur(Math.max(0, spanOf(b)))}
                        </td>
                        <td
                          className="tabnum hidden lg:table-cell"
                          title={new Date(b.lastActivityAt).toLocaleString()}
                        >
                          {relTime(Date.parse(b.lastActivityAt))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {builds && builds.length > 0 && (
            <div className="border-t border-line px-4 py-2.5 text-xs leading-4 text-text-muted">
              Showing <span className="font-medium text-text-secondary">{rows.length}</span> of{' '}
              {builds.length} builds
            </div>
          )}
        </div>
      </Panel>
    </Page>
  );
}

type BuildTab = 'tests' | 'sessions' | 'insights';

function BuildView({
  name,
  onBack,
  onMissing,
  insights,
  onInsightsChange,
}: {
  name: string;
  onBack: () => void;
  /** The address named a build that does not exist, or that this viewer cannot see. */
  onMissing: () => void;
  /** The Insights tab, in the address: it is the tab shown whenever this is set. */
  insights: InsightsPlace | null;
  onInsightsChange: (place: InsightsPlace | null, opts?: { replace?: boolean }) => void;
}) {
  const [build, setBuild] = useState<BuildSummary | null>(null);
  const [error, setError] = useState<Error | null>(null);
  // Tests lead when the build has any; until it is read, neither is chosen.
  const [chosenTab, setChosenTab] = useState<BuildTab | null>(null);
  // Nothing is compared until the tab is opened; after that it stays as it was left.
  const [keptInsights, setKeptInsights] = useState(insights);
  useEffect(() => {
    if (insights) setKeptInsights(insights);
  }, [insights]);
  const insightsPlace = insights ?? keptInsights;
  const [status, setStatus] = useState('');
  const [device, setDevice] = useState('');
  const [tag, setTag] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  // The session whose evidence is open, and the moment to open it at (a test's start, from the
  // Tests list); a row of the sessions table opens it plainly.
  const [open, setOpen] = useState<{ id: string; at: string | null } | null>(null);
  // What opened the evidence gets the focus back when it closes, so the list is where it was.
  const opener = useRef<HTMLElement | null>(null);
  const openEvidence = useCallback((id: string, at: string | null) => {
    opener.current = document.activeElement as HTMLElement | null;
    setOpen({ id, at });
  }, []);
  const onOpenChange = useCallback(
    (id: string | null, opts?: { replace?: boolean }) => {
      if (id) return openEvidence(id, null);
      // Closed by the list, not by a person: the session was not there to show.
      if (opts?.replace) toast('This session was removed, or you cannot see it', 'error');
      setOpen(null);
      if (opener.current?.isConnected) opener.current.focus();
    },
    [openEvidence],
  );
  const onUnreachable = useCallback(() => {
    toast('The session could not be opened. Try again.', 'error');
    setOpen(null);
  }, []);
  const missing = useRef(onMissing);
  missing.current = onMissing;
  useEffect(() => {
    let live = true;
    fetchV1Build(name)
      .then((b) => live && setBuild(b))
      .catch((err) => {
        if (!live) return;
        // Like a device or a session the address names: the list alone, and the name dropped.
        if ((err as { status?: number })?.status === 404) missing.current();
        else setError(err);
      });
    return () => {
      live = false;
    };
  }, [name]);
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  // A test on several phones runs one session per phone: the device is what tells them apart.
  const devices = build?.devices ?? [];
  const unfiltered: RunFilter = {
    build: name,
    ...(device ? { device } : {}),
    ...(tag ? { tag } : {}),
    ...(category ? { category } : {}),
    ...(q ? { q } : {}),
  };
  const filter: RunFilter = {
    ...(status ? { status: status as RunFilter['status'] } : {}),
    ...unfiltered,
  };
  // The status filter counts every status of what the device and search leave in.
  const all = useSummary(unfiltered);
  // The reasons are of the whole build, whichever device or reason is chosen.
  const whole = useSummary({ build: name });
  const statusOptions: [string, string][] = STATUS_OPTIONS.map(([key, label]) => {
    const n = all ? (key === '' ? all.current.total : all.current[key as 'passed']) : undefined;
    return [key, n === undefined ? label : `${label} (${n.toLocaleString()})`];
  });
  const deviceOptions: [string, string][] = [
    ['', 'All'],
    ...devices.map((d): [string, string] => [
      d.udid,
      `${d.name}${d.failed > 0 ? ` (${d.failed} failed)` : d.running > 0 ? ` (${d.running} running)` : ''}`,
    ]),
  ];

  /** Every failed session of the build, not just the loaded page: one per line, with its reason. */
  const copyFailed = async () => {
    setCopying(true);
    try {
      const { sessions, truncated } = await fetchFailedRuns(unfiltered);
      if (sessions.length === 0) {
        setMessage(
          device || q || tag || category
            ? 'No failed sessions match.'
            : 'No failed sessions in this build.',
        );
        return;
      }
      const text = sessions
        .map((s) => `${titleOf(s)}${s.failureReason ? ` — ${s.failureReason}` : ''}`)
        .join('\n');
      await navigator.clipboard.writeText(text);
      setMessage(
        `Copied ${sessions.length} failed session${sessions.length === 1 ? '' : 's'}${truncated ? ' (the newest 5,000)' : ''}.`,
      );
    } catch (err: any) {
      setMessage(err?.message ?? 'Could not copy the failed sessions');
    } finally {
      setCopying(false);
    }
  };

  /** Drops the failure reason and the Failed status it set, but not a status chosen since. */
  const clearReason = () => {
    setCategory(null);
    if (status === 'failed') setStatus('');
  };

  const r = build ? rate(build.passed, build.failed) : null;
  const reasons = whole?.failureCategories ?? [];
  const tests = build?.tests ?? null;
  const tab: BuildTab = insights ? 'insights' : tests ? (chosenTab ?? 'tests') : 'sessions';
  const setTab = (to: BuildTab) => {
    if (to === 'insights') {
      onInsightsChange(insightsPlace ?? { baseline: null, change: null });
      return;
    }
    setChosenTab(to);
    if (insights) onInsightsChange(null);
  };
  const dt = 'text-text-muted';
  const dd = 'm-0 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1';

  return (
    <Page
      title={
        <span className="inline-flex max-w-full flex-wrap items-center gap-x-3 gap-y-1">
          <span className="min-w-0 break-words">{name}</span>
          {build && (
            <Status tone={BUILD_TONE[build.status].tone}>{BUILD_TONE[build.status].label}</Status>
          )}
        </span>
      }
      subtitle={
        build ? (
          <>
            <span title={new Date(build.startedAt).toLocaleString()}>
              Started {relTime(Date.parse(build.startedAt))}
            </span>
            {' · '}
            {build.status === 'running'
              ? `${formatDur(Math.max(0, spanOf(build)))} so far`
              : `took ${formatDur(Math.max(0, spanOf(build)))}`}
            {devices.length > 1 ? ` · ${devices.length} devices` : ''}
          </>
        ) : undefined
      }
      right={
        <div className="flex flex-wrap items-center gap-2">
          {/* From 768px the top bar's "Builds" crumb leads back; below it only names this build. */}
          <Btn variant="secondary" size="md" onClick={onBack} className="md:hidden">
            ← All builds
          </Btn>
          <Btn
            variant="secondary"
            size="md"
            icon={<IconCopy size={16} />}
            disabled={copying || (all?.current.failed ?? 0) === 0}
            onClick={copyFailed}
          >
            Copy failed sessions
          </Btn>
          <ExportButtons filter={filter} onMessage={setMessage} />
        </div>
      }
    >
      {error && <FieldError>{error.message}</FieldError>}
      {message && (
        <div role="status" className="text-sm text-text-secondary">
          {message}
        </div>
      )}
      {!build && !error && <Skeleton height={72} />}

      {build && (
        // The build in three lines, tests before the sessions that ran them, then why it failed.
        <section aria-label="Result" className="flex flex-col gap-3" style={sectionStyle}>
          <BuildSource info={build.info} />
          <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-6 gap-y-2 text-sm leading-5">
            {tests && (
              <>
                <dt className={dt}>Tests</dt>
                <dd className={dd}>
                  <span className="tabnum font-semibold text-ink">
                    {tests.total.toLocaleString()}
                  </span>
                  {testCountParts(tests).map((p) => (
                    <CountWord key={p.key} tone={p.tone}>
                      {p.count.toLocaleString()} {p.word}
                    </CountWord>
                  ))}
                </dd>
              </>
            )}
            <dt className={dt}>Sessions</dt>
            <dd className={dd}>
              <span className="tabnum font-semibold text-ink">{build.total.toLocaleString()}</span>
              {build.failed > 0 && (
                <CountWord tone="error">{build.failed.toLocaleString()} failed</CountWord>
              )}
              {build.running > 0 && (
                <CountWord tone="busy">{build.running.toLocaleString()} running</CountWord>
              )}
              {build.passed > 0 && (
                <CountWord tone="ok">{build.passed.toLocaleString()} passed</CountWord>
              )}
              {(build.overLimit ?? 0) > 0 && (
                <CountWord tone="warn">
                  <span title="Over their xenon:performanceThresholds">
                    {build.overLimit!.toLocaleString()} over limit
                  </span>
                </CountWord>
              )}
              {r !== null && <span className="tabnum text-text-muted">{r}% pass rate</span>}
            </dd>
            {reasons.length > 0 && (
              <>
                <dt className={dt}>Failed with</dt>
                <dd className={`${dd} gap-x-2`}>
                  {reasons.map((c) => {
                    const on = category === c.category;
                    return (
                      <Btn
                        key={c.category}
                        size="sm"
                        aria-pressed={on}
                        active={on}
                        title={
                          on
                            ? 'Show every session again'
                            : `Show the sessions that failed with ${sentence(c.category).toLowerCase()}`
                        }
                        onClick={() => {
                          if (on) clearReason();
                          else {
                            setCategory(c.category);
                            setStatus('failed');
                          }
                          setTab('sessions');
                        }}
                      >
                        {sentence(c.category)}
                        <span className="tabnum font-normal text-text-muted">{c.count}</span>
                      </Btn>
                    );
                  })}
                </dd>
              </>
            )}
          </dl>
          <ResultBar {...build} className="h-1.5 w-full" />
        </section>
      )}

      {build && (
        <Panel noPad style={{ ...sectionStyle, minWidth: 0 }}>
          {/* Insights also without a test: the build's report may be what did not arrive. */}
          <CountTabs
            label="Tests, sessions or insights"
            value={tab}
            onChange={(v) => setTab(v as BuildTab)}
            options={[
              ...(tests ? [{ key: 'tests', label: 'Tests', count: tests.total }] : []),
              { key: 'sessions', label: 'Sessions', count: build.total },
              { key: 'insights', label: 'Insights', mark: <IconCompare size={20} /> },
            ]}
          />
          {/* All stay mounted: an opened test, a filter and a scrolled list survive a look at another. */}
          {tests && (
            <div role="tabpanel" aria-label="Tests" hidden={tab !== 'tests'}>
              <TestsList build={name} onOpenSession={openEvidence} />
            </div>
          )}
          {insightsPlace && (
            <div role="tabpanel" aria-label="Insights" hidden={tab !== 'insights'}>
              <BuildInsights
                build={name}
                place={insightsPlace}
                // An answer may come while another tab is showing: it never brings this one back.
                onPlaceChange={insights ? onInsightsChange : setKeptInsights}
                onOpenSession={openEvidence}
              />
            </div>
          )}
          <div role="tabpanel" aria-label="Sessions" hidden={tab !== 'sessions'}>
            {/* No overflow clipping here: the filter menus hang below the toolbar. */}
            <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
              <FilterPill
                label="status"
                value={status}
                setValue={setStatus}
                options={statusOptions}
              />
              {devices.length > 1 && (
                <FilterPill
                  label="device"
                  value={device}
                  setValue={setDevice}
                  options={deviceOptions}
                />
              )}
              <Input
                icon={<IconSearch size={14} />}
                placeholder="Search name, device, failure"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
              />
              {category && (
                <ActiveFilter
                  label="Failure"
                  value={sentence(category)}
                  onClear={clearReason}
                  plain
                />
              )}
              {tag && <ActiveFilter label="Tag" value={tag} onClear={() => setTag(null)} />}
            </div>
          </div>
          {/* Outside the hidden panel: a session opened from a test shows its evidence over its tab. */}
          <SessionTable
            filter={filter}
            onTag={setTag}
            hideBuild
            listHidden={tab !== 'sessions'}
            openId={open?.id ?? null}
            openAt={open?.at ?? null}
            onOpenChange={onOpenChange}
            onUnreachable={onUnreachable}
            empty={<EmptyState icon={IconSessions} title="No sessions match" compact />}
          />
        </Panel>
      )}

      {/* This build beside the builds before it (PERF-012), one line until it is opened. */}
      {build && (
        <PerformanceTrend
          filter={{}}
          by="build"
          highlight={name}
          collapsible
          openKey="xenon.builds.trendOpen"
        />
      )}
    </Page>
  );
}
