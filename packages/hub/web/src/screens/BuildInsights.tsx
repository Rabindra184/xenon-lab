// What changed in a build's tests since another build (the Insights tab of the build page,
// docs/adr/0064): a baseline to pick, the two builds side by side, and the tests whose results
// differ, each opening on its attempts in both builds and the sessions they ran on.
// Build names, test ids and messages come from tests and reports: rendered as text only.

import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  CountWord,
  EmptyState,
  FieldError,
  IconChevDown,
  IconChevRight,
  IconRefresh,
  IconSearch,
  Input,
  STATE_COLOR,
  Skeleton,
  StatusDot,
} from '../primitives';
import { FilterPill } from './Sessions';
import { BuildSource } from './BuildSource';
import { VariantDetail, Verdict } from './BuildTests';
import type { OpenSession } from './BuildTests';
import {
  ACCESS_CHANGED_EVENT,
  comparisonChanged,
  fetchBuildPage,
  fetchBuildTests,
  fetchComparison,
} from '../api';
import type { ApiError, BuildPage } from '../api';
import type { InsightsPlace } from '../routing';
import type { TestVariant } from '../types';
import {
  SECTION_TITLES,
  buildNotes,
  changeKey,
  changeOptions,
  changeSummary,
  changeWord,
  matchedWords,
  percent,
  refusalOf,
  rowKey,
  sameAsRow,
  sectionOf,
  warningWords,
} from '../testInsightsModel';
import type {
  BuildComparison,
  ComparedBuild,
  ComparedVerdict,
  ComparisonRow,
} from '../testInsightsModel';
import {
  PAGE,
  newestAttempt,
  readListAgain,
  testCountParts,
  testQuery,
  testWords,
  verdictOf,
} from '../testResultsModel';
import { formatDur, relTime } from '../format';

const PICKER_PAGE = 20;
/** The longest build name the Hub takes. */
const NAME_MAX = 200;

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

/** `value`, 300 ms after it last changed, so a search asks the Hub once the typing stops. */
function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), 300);
    return () => clearTimeout(t);
  }, [value]);
  return settled;
}

export function BuildInsights({
  build,
  place,
  onPlaceChange,
  onOpenSession,
}: {
  build: string;
  place: InsightsPlace;
  onPlaceChange: (place: InsightsPlace, opts?: { replace?: boolean }) => void;
  onOpenSession: OpenSession;
}) {
  const { baseline, change } = place;
  const [picking, setPicking] = useState(false);
  // The same baseline picked again is asked for again; only Cancel goes back to what was read.
  const [picks, setPicks] = useState(0);
  // Why the baseline the page had is no longer one, shown over the picker until another is picked.
  const [dropped, setDropped] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);

  const pick = (name: string) => {
    setPicking(false);
    setPicks((n) => n + 1);
    setDropped(null);
    // The list that held the focus goes away with the choice.
    top.current?.focus();
    if (name !== baseline) onPlaceChange({ baseline: name, change: null });
  };

  // Also when Back or a link names another baseline: the picker was for the one before.
  useEffect(() => {
    setPicking(false);
    if (baseline) setDropped(null);
  }, [baseline]);

  return (
    <div ref={top} tabIndex={-1} className="min-w-0 outline-none">
      {(!baseline || picking) && (
        <BaselinePicker
          build={build}
          note={dropped}
          onPick={pick}
          onCancel={
            baseline
              ? () => {
                  setPicking(false);
                  top.current?.focus();
                }
              : null
          }
        />
      )}
      {/* Kept while another baseline is looked for: Cancel comes back to it as it was. */}
      {baseline && (
        <div hidden={picking}>
          <Comparison
            // Another baseline is another comparison: nothing of the last one is kept.
            key={`${picks}:${baseline}`}
            build={build}
            baseline={baseline}
            change={change}
            onChange={(c) => onPlaceChange({ baseline, change: c }, { replace: true })}
            onPickAnother={() => setPicking(true)}
            onUnavailable={() => {
              setDropped(
                `“${baseline}” could not be read as the baseline. It may have been removed, or you may no longer have access to it.`,
              );
              onPlaceChange({ baseline: null, change: null }, { replace: true });
            }}
            onOpenSession={onOpenSession}
          />
        </div>
      )}
    </div>
  );
}

// ───────── Picking the baseline ─────────

/** Every other build, searched and paged by the Hub: the page's own list stops at 200. */
function BaselinePicker({
  build,
  note,
  onPick,
  onCancel,
}: {
  build: string;
  note: string | null;
  onPick: (name: string) => void;
  onCancel: (() => void) | null;
}) {
  const [search, setSearch] = useState('');
  const q = useSettled(search).trim().slice(0, NAME_MAX);
  const [builds, setBuilds] = useState<BuildPage['builds']>([]);
  const [after, setAfter] = useState<Pick<BuildPage, 'nextBefore' | 'nextBeforeName'> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const call = useRef(0);

  const load = useCallback(
    async (from: typeof after) => {
      const mine = ++call.current;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchBuildPage(q, from, PICKER_PAGE);
        if (mine !== call.current) return;
        // A build can become active and move up between two pages: it is listed once.
        setBuilds((prev) => {
          const seen = new Set(from ? prev.map((b) => b.name) : []);
          return [...(from ? prev : []), ...page.builds.filter((b) => !seen.has(b.name))];
        });
        setAfter(page.nextBefore ? page : null);
      } catch (err) {
        if (mine === call.current) setError(err as Error);
      } finally {
        if (mine === call.current) setLoading(false);
      }
    },
    [q],
  );
  useEffect(() => {
    setBuilds([]);
    setAfter(null);
    void load(null);
    // An answer that arrives after the picker has gone is nobody's.
    return () => void call.current++;
  }, [load]);

  const others = builds.filter((b) => b.name !== build);
  return (
    <section aria-label="Choose a baseline">
      <div className="flex flex-col gap-3 border-b border-line p-4">
        <div>
          <h2 className="m-0 text-sm font-semibold leading-5 text-ink">Choose a baseline</h2>
          <p className="m-0 mt-1 text-[13px] leading-5 text-text-secondary">
            Pick an earlier build to see which tests changed since it.
          </p>
        </div>
        {note && (
          <div role="status" className="break-words text-[13px] leading-5 text-text-secondary">
            {note}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            icon={<IconSearch size={14} />}
            placeholder="Search builds by name"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ flex: '1 1 200px', minWidth: 160, maxWidth: 420 }}
          />
          {onCancel && (
            <Btn variant="secondary" size="md" onClick={onCancel}>
              Cancel
            </Btn>
          )}
        </div>
      </div>
      {loading && others.length === 0 && <Loading />}
      {!loading && !error && others.length === 0 && !after && (
        <EmptyState
          icon={IconSearch}
          title={q ? 'No other build matches' : 'No other build to compare with'}
          note={
            q
              ? 'Clear the search to see every build.'
              : 'Once another build has run, its results can be compared with this one.'
          }
          compact
        />
      )}
      {others.length > 0 && (
        <ul className="m-0 min-w-0 list-none p-0">
          {/* Older builds may share a name; the Hub then says they cannot be compared. */}
          {others.map((b) => (
            <li
              key={`${b.name}\u0000${b.startedAt}`}
              className="border-b border-line last:border-0"
            >
              <button
                type="button"
                onClick={() => onPick(b.name)}
                className="flex w-full min-w-0 flex-col gap-1 px-4 py-3 text-left transition-colors duration-150 ease-out hover:bg-inset md:flex-row md:items-start md:gap-4"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="break-words text-[13px] font-medium leading-5 text-ink">
                    {b.name}
                  </span>
                  {/* Without its CI link: a link cannot sit inside a button. */}
                  <BuildSource info={b.info && { ...b.info, runUrl: undefined }} />
                </span>
                <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs leading-5 text-text-secondary">
                  {b.tests ? (
                    <Counts tests={b.tests} />
                  ) : (
                    <span className="text-text-muted">No test results</span>
                  )}
                  <span title={new Date(b.startedAt).toLocaleString()}>
                    {relTime(Date.parse(b.startedAt))}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <Problem message={error.message} onRetry={() => void load(after)} />}
      {after && !error && (
        <div className="border-t border-line p-3">
          <Btn variant="secondary" size="sm" disabled={loading} onClick={() => void load(after)}>
            Show more
          </Btn>
        </div>
      )}
    </section>
  );
}

// ───────── The comparison ─────────

/**
 * Reads a comparison a page at a time. The counts and the rows shown are always of one reading:
 * when results changed since the last page both are read again from the start, as far as was shown.
 * An answer to an older question (another filter, another search) is dropped.
 */
function useComparison(build: string, baseline: string, change: string | null, search: string) {
  const q = testQuery(useSettled(search));
  const [anyRepository, setAnyRepository] = useState(false);
  const [head, setHead] = useState<BuildComparison | null>(null);
  const [rows, setRows] = useState<ComparisonRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const call = useRef(0);
  const shown = useRef(0);
  shown.current = rows.length;

  const load = useCallback(
    async (cursor: string | null, want: number) => {
      const mine = ++call.current;
      const read = (opts: { cursor: string | null; limit: number }) =>
        fetchComparison(build, baseline, {
          change,
          q,
          allowDifferentRepository: anyRepository,
          ...opts,
        });
      setLoading(true);
      try {
        if (cursor) {
          try {
            const page = await read({ cursor, limit: PAGE });
            if (mine !== call.current) return;
            setRows((prev) => [...prev, ...page.rows]);
            setNext(page.next);
            setError(null);
            return;
          } catch (err) {
            if (!comparisonChanged(err)) throw err;
            if (mine !== call.current) return;
          }
        }
        const whole = await readListAgain(read, (p) => p.rows, want, comparisonChanged);
        if (mine !== call.current) return;
        setHead(whole.first);
        setRows(whole.rows);
        setNext(whole.next);
        setError(null);
      } catch (err) {
        if (mine === call.current) setError(err as ApiError);
      } finally {
        if (mine === call.current) setLoading(false);
      }
    },
    [build, baseline, change, q, anyRepository],
  );

  useEffect(() => {
    // The counts are of every test whatever the filter, so they stay; the old filter's rows and
    // cursor do not.
    setRows([]);
    setNext(null);
    void load(null, PAGE);
    return () => void call.current++;
  }, [load]);

  const refresh = useCallback(() => void load(null, Math.max(shown.current, PAGE)), [load]);
  // A changed role or team changes what may be seen of either build.
  useEffect(() => {
    window.addEventListener(ACCESS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(ACCESS_CHANGED_EVENT, refresh);
  }, [refresh]);

  return {
    head,
    rows,
    loading,
    error,
    refresh,
    more: next ? () => void load(next, shown.current + PAGE) : null,
    allowAnyRepository: () => setAnyRepository(true),
  };
}

function Comparison({
  build,
  baseline,
  change,
  onChange,
  onPickAnother,
  onUnavailable,
  onOpenSession,
}: {
  build: string;
  baseline: string;
  change: InsightsPlace['change'];
  onChange: (change: InsightsPlace['change']) => void;
  onPickAnother: () => void;
  onUnavailable: () => void;
  onOpenSession: OpenSession;
}) {
  const [search, setSearch] = useState('');
  const { head, rows, loading, error, refresh, more, allowAnyRepository } = useComparison(
    build,
    baseline,
    change,
    search,
  );
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setOpenRows((prev) => {
      const set = new Set(prev);
      if (!set.delete(key)) set.add(key);
      return set;
    });

  const refusal = error ? refusalOf(error) : null;
  const unavailable = useRef(onUnavailable);
  unavailable.current = onUnavailable;
  const gone = refusal?.kind === 'unavailable';
  useEffect(() => {
    if (gone) unavailable.current();
  }, [gone]);
  if (gone) return null;

  const another = (
    <Btn variant="secondary" size="sm" onClick={onPickAnother}>
      Change baseline
    </Btn>
  );

  // What was refused and what can be done about it, whether or not a comparison is shown under it.
  const refused = refusal && (
    <div className="flex flex-col gap-3 p-4">
      {refusal.kind === 'older_hub' && (
        <p role="alert" className="m-0 text-[13px] leading-5 text-text-secondary">
          This Hub cannot compare builds yet. Update it to use this tab; Tests and Sessions work as
          before.
        </p>
      )}
      {refusal.kind === 'different_repository' && (
        <p role="alert" className="m-0 text-[13px] leading-5 text-text-secondary">
          These builds are of different repositories, so a test with the same id may not be the same
          test.
        </p>
      )}
      {(refusal.kind === 'retry' || refusal.kind === 'other_baseline') && (
        <div role="alert">
          <FieldError>{refusal.message}</FieldError>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {refusal.kind === 'different_repository' && (
          <Btn variant="secondary" size="sm" disabled={loading} onClick={allowAnyRepository}>
            Compare anyway
          </Btn>
        )}
        {refusal.kind === 'retry' && (
          <Btn variant="secondary" size="sm" disabled={loading} onClick={refresh}>
            Try again
          </Btn>
        )}
        {!head && refusal.kind !== 'older_hub' && another}
      </div>
    </div>
  );

  if (!head) {
    if (!refused) return <Loading />;
    return (
      <>
        <div className="break-words px-4 pt-4 text-[13px] leading-5 text-text-secondary">
          Compared with <span className="font-medium text-ink">{baseline}</span>
        </div>
        {refused}
      </>
    );
  }

  const summary = changeSummary(head);
  const filtered = change !== null || testQuery(search) !== '';
  return (
    <>
      <div className="flex min-w-0 flex-col gap-4 border-b border-line p-4">
        <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
          <BuildSide title="Baseline" build={head.baseline} action={another} />
          <BuildSide title="This build" build={head.current} />
        </div>
        {warningWords(head.warnings).map((w) => (
          <p
            key={w}
            className="m-0 flex items-baseline gap-1.5 text-[13px] leading-5 text-text-secondary"
          >
            <StatusDot color={STATE_COLOR.warn} size={8} />
            <span className="min-w-0">{w}</span>
          </p>
        ))}
        <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-2 text-[13px] leading-5 sm:grid-cols-[max-content_minmax(0,1fr)]">
          {summary.map((s) => (
            <Fact key={s.section} name={SECTION_TITLES[s.section]}>
              {s.parts.map((p) => (
                <CountWord key={p.word} tone={p.tone}>
                  {p.count.toLocaleString()} {p.word}
                </CountWord>
              ))}
            </Fact>
          ))}
          <Fact name="Pass rate">
            <span>{matchedWords(head.matched)}</span>
          </Fact>
        </dl>
        <p className="m-0 text-xs leading-4 text-text-muted">
          <span title={new Date(head.observedAt).toLocaleString()}>
            Read at {clock(head.observedAt)}
          </span>
          , from the devices you have access to. A test is matched by its id and variant, so a
          renamed one shows as added and not observed.
        </p>
      </div>

      {/* No overflow clipping here: the filter's menu hangs below the toolbar. */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <FilterPill
          label="change"
          value={change ?? ''}
          setValue={(v) => onChange(changeKey(v))}
          options={changeOptions(head)}
        />
        <Input
          icon={<IconSearch size={14} />}
          placeholder="Search test id"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
        />
        <Btn
          variant="secondary"
          size="md"
          icon={<IconRefresh size={14} />}
          disabled={loading}
          onClick={refresh}
        >
          Refresh
        </Btn>
      </div>

      {refused}
      {loading && rows.length === 0 && <Loading />}
      {!loading && !refusal && rows.length === 0 && (
        <EmptyState
          icon={IconSearch}
          title={filtered ? 'No tests match' : 'No tests to compare'}
          note={
            filtered
              ? 'Try another change or clear the search.'
              : 'Neither build has a test result you can see.'
          }
          compact
        />
      )}
      {rows.length > 0 && (
        <ul className="m-0 min-w-0 list-none p-0" aria-label="Tests by what changed">
          {rows.map((row, i) => {
            const section = sectionOf(row);
            const key = rowKey(row);
            return (
              <Fragment key={key}>
                {(i === 0 || sectionOf(rows[i - 1]) !== section) && (
                  <li className="border-b border-line bg-canvas px-4 py-2">
                    <h3 className="m-0 text-[13px] font-semibold leading-5 text-ink">
                      {SECTION_TITLES[section]}
                    </h3>
                  </li>
                )}
                <ChangeItem
                  row={row}
                  builds={{ before: head.baseline.name, after: head.current.name }}
                  // A new reading may show other attempts: what was opened is read again with it.
                  observedAt={head.observedAt}
                  open={openRows.has(key)}
                  onToggle={() => toggle(key)}
                  onRefresh={refresh}
                  onUnavailable={refresh}
                  onOpenSession={onOpenSession}
                />
              </Fragment>
            );
          })}
        </ul>
      )}
      {more && (
        <div className="border-t border-line p-3">
          <Btn variant="secondary" size="sm" disabled={loading} onClick={more}>
            Show more
          </Btn>
        </div>
      )}
    </>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-text-muted">{name}</dt>
      <dd className="m-0 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">{children}</dd>
    </>
  );
}

const Counts = ({ tests }: { tests: NonNullable<ComparedBuild['tests']> }) => (
  <>
    {testCountParts(tests).map((p) => (
      <CountWord key={p.key} tone={p.tone}>
        {p.count.toLocaleString()} {p.word}
      </CountWord>
    ))}
  </>
);

/** One of the two builds: where it came from, its own results, and what to know before reading it. */
function BuildSide({
  title,
  build,
  action,
}: {
  title: string;
  build: ComparedBuild;
  action?: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="m-0 text-sm font-semibold leading-5 text-ink">{title}</h2>
        {action}
      </div>
      <div className="break-words text-[13px] leading-5 text-ink">{build.name}</div>
      <BuildSource info={build.info} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] leading-5 text-text-secondary">
        {build.tests ? (
          <>
            <span className="tabnum font-medium text-ink">
              {build.tests.total.toLocaleString()} {build.tests.total === 1 ? 'test' : 'tests'}
            </span>
            <Counts tests={build.tests} />
            {build.passRate !== null && (
              <span className="tabnum">{percent(build.passRate)} of verdicts passed</span>
            )}
          </>
        ) : (
          <span>No test results</span>
        )}
      </div>
      {buildNotes(build).map((note) => (
        <div key={note} className="text-xs leading-4 text-text-muted">
          {note}
        </div>
      ))}
    </section>
  );
}

// ───────── One test ─────────

const EDGES = new Set(['ok', 'busy', 'held', 'warn', 'error']);

function Side({ side }: { side: ComparedVerdict | null }) {
  return side ? (
    <Verdict status={side.status} />
  ) : (
    <span className="whitespace-nowrap text-text-muted">Not observed</span>
  );
}

const PassedOnRetry = () => (
  <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
    <StatusDot color={STATE_COLOR.warn} size={8} />
    Passed on retry
  </span>
);

function ChangeItem({
  row,
  builds,
  observedAt,
  open,
  onToggle,
  onRefresh,
  onUnavailable,
  onOpenSession,
}: {
  row: ComparisonRow;
  builds: { before: string; after: string };
  observedAt: string;
  open: boolean;
  onToggle: () => void;
  onRefresh: () => void;
  onUnavailable: () => void;
  onOpenSession: OpenSession;
}) {
  // A test id is any text up to 512 characters, so it is never the element's id.
  const regionId = useId();
  const words = testWords({ testCase: row.testCase, suite: null });
  const tone = row.after ? verdictOf(row.after.status).tone : 'off';
  return (
    <li
      className="ds-edge min-w-0 border-b border-line last:border-b-0"
      data-tone={EDGES.has(tone) ? tone : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={onToggle}
        className="flex w-full min-w-0 items-start gap-2 px-4 py-3 text-left transition-colors duration-150 ease-out hover:bg-inset"
      >
        <span className="mt-0.5 flex-none text-text-muted">
          {open ? <IconChevDown size={14} /> : <IconChevRight size={14} />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1.5 md:flex-row md:items-start md:gap-4">
          <span className="flex min-w-0 flex-col md:flex-1">
            <span
              className={`break-words text-[13px] font-medium leading-5 text-ink ${open ? '' : 'line-clamp-2'}`}
              title={open ? undefined : row.testCase}
            >
              {words.title}
            </span>
            {(words.caption || row.variant) && (
              <span className="flex min-w-0 flex-wrap gap-x-2 text-xs leading-4 text-text-muted">
                {words.caption && <span className="min-w-0 break-words">{words.caption}</span>}
                {row.variant && <span className="min-w-0 break-all font-mono">{row.variant}</span>}
              </span>
            )}
          </span>
          <span className="flex min-w-0 flex-col gap-1 text-xs leading-5 text-text-secondary md:max-w-[50%] md:flex-none md:items-end">
            <span className="text-[13px] font-medium text-ink">{changeWord(row)}</span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="sr-only">Baseline:</span>
              <Side side={row.before} />
              <span aria-hidden="true" className="text-text-faint">
                →
              </span>
              <span className="sr-only">This build:</span>
              <Side side={row.after} />
              {row.after?.flaky && <PassedOnRetry />}
            </span>
          </span>
        </span>
      </button>
      <div id={regionId} hidden={!open} className="min-w-0">
        {open && (
          <RowDetail
            key={observedAt}
            row={row}
            builds={builds}
            wholeId={words.title !== row.testCase}
            onRefresh={onRefresh}
            onUnavailable={onUnavailable}
            onOpenSession={onOpenSession}
          />
        )}
      </div>
    </li>
  );
}

type Detail =
  | { state: 'loading' }
  | { state: 'ready'; before: TestVariant | null; after: TestVariant | null }
  /** The attempts are not the ones the row was classified by. */
  | { state: 'changed' }
  | { state: 'failed'; message: string };

/** The test's attempts in both builds, read when the row is opened and checked against it. */
function RowDetail({
  row,
  builds,
  wholeId,
  onRefresh,
  onUnavailable,
  onOpenSession,
}: {
  row: ComparisonRow;
  builds: { before: string; after: string };
  wholeId: boolean;
  onRefresh: () => void;
  onUnavailable: () => void;
  onOpenSession: OpenSession;
}) {
  const [detail, setDetail] = useState<Detail>({ state: 'loading' });
  const [tries, setTries] = useState(0);
  const unavailable = useRef(onUnavailable);
  unavailable.current = onUnavailable;
  const { testCase, variant } = row;
  const { before: baseline, after: current } = builds;
  // The row is what the list showed when this was opened; a new reading mounts it afresh.
  const shown = useRef(row);

  useEffect(() => {
    let live = true;
    setDetail({ state: 'loading' });
    const read = async (name: string): Promise<TestVariant | null> => {
      const page = await fetchBuildTests(name, { testCase });
      return page.tests[0]?.variants.find((v) => v.variant === variant) ?? null;
    };
    // Both sides, also one the row says has no attempt: it may have one by now.
    Promise.all([read(baseline), read(current)])
      .then(([before, after]) => {
        if (!live) return;
        const same =
          sameAsRow(shown.current.before, before) && sameAsRow(shown.current.after, after);
        setDetail(same ? { state: 'ready', before, after } : { state: 'changed' });
      })
      .catch((err: ApiError) => {
        if (!live) return;
        // A build that is gone, or no longer the viewer's to see: the comparison says so itself.
        if (err.status === 404) unavailable.current();
        else setDetail({ state: 'failed', message: err.detail ?? err.message });
      });
    return () => {
      live = false;
    };
  }, [baseline, current, testCase, variant, tries]);

  return (
    <div className="flex min-w-0 flex-col gap-4 px-4 pb-4 pl-10">
      {wholeId && (
        <div className="break-all font-mono text-xs leading-4 text-text-muted">{testCase}</div>
      )}
      {detail.state === 'loading' && (
        <div aria-busy="true">
          <Skeleton height={56} />
        </div>
      )}
      {detail.state === 'changed' && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 text-[13px] leading-5 text-text-secondary"
        >
          Results have changed.
          <Btn variant="secondary" size="sm" onClick={onRefresh}>
            Refresh comparison
          </Btn>
        </div>
      )}
      {detail.state === 'failed' && (
        <Problem bare message={detail.message} onRetry={() => setTries((n) => n + 1)} />
      )}
      {detail.state === 'ready' && (
        <div className="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-2">
          <Attempts title="This build" v={detail.after} onOpenSession={onOpenSession} />
          <Attempts title="Baseline" v={detail.before} onOpenSession={onOpenSession} />
        </div>
      )}
    </div>
  );
}

function Attempts({
  title,
  v,
  onOpenSession,
}: {
  title: string;
  v: TestVariant | null;
  onOpenSession: OpenSession;
}) {
  const newest = v && newestAttempt(v);
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-5 text-text-secondary">
        <h4 className="m-0 text-[13px] font-semibold text-ink">{title}</h4>
        {newest && (
          <>
            <Verdict status={newest.status} />
            <span>Attempt {newest.attempt}</span>
            <span title={new Date(newest.startedAt).toLocaleString()}>
              {relTime(Date.parse(newest.startedAt))}
            </span>
            {newest.durationMs !== null && (
              <span className="tabnum">{formatDur(newest.durationMs)}</span>
            )}
            {v.flaky && <PassedOnRetry />}
          </>
        )}
      </div>
      {v && newest ? (
        <VariantDetail v={v} heading={false} narrow onOpenSession={onOpenSession} />
      ) : (
        <div className="text-xs leading-4 text-text-muted">
          Not observed: this build has no attempt of the test on the devices you have access to.
        </div>
      )}
    </section>
  );
}

// ───────── Small parts ─────────

const Loading = () => (
  <div aria-busy="true" className="flex flex-col gap-3 p-4">
    {[0, 1, 2].map((i) => (
      <Skeleton key={i} height={20} />
    ))}
  </div>
);

function Problem({
  message,
  onRetry,
  bare,
}: {
  message: string;
  onRetry: () => void;
  /** Inside a row, which has its own space around it. */
  bare?: boolean;
}) {
  return (
    <div role="alert" className={`flex flex-wrap items-center gap-3 ${bare ? '' : 'p-4'}`}>
      <FieldError>{message}</FieldError>
      <Btn variant="secondary" size="sm" onClick={onRetry}>
        Try again
      </Btn>
    </div>
  );
}
