// A build's test results (the Tests tab of the build page): one row per test id, a verdict per
// variant, and, opened, the sessions each attempt ran on, each opening at the test's window.
// Test ids, suites and failure messages come from tests and reports: rendered as text only.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Btn,
  EmptyState,
  IconChevDown,
  IconChevRight,
  IconSearch,
  Input,
  LoadError,
  Platform as PlatformBadge,
  STATE_COLOR,
  Skeleton,
  StatusDot,
} from '../primitives';
import { FilterPill } from './Sessions';
import { fetchBuildTests, testsChanged } from '../api';
import type { TestAttempt, TestPage, TestRow, TestSessionLink, TestVariant } from '../types';
import {
  TEST_STATUS_FILTERS,
  attemptsWord,
  boundedMessage,
  earlierAttempts,
  linkPlatform,
  mergeTestPages,
  newestAttempt,
  noSessionWord,
  failedSessionNote,
  openWord,
  readAgain,
  testQuery,
  testWords,
  variantsDiffer,
  verdictOf,
} from '../testResultsModel';
import { formatDur, relTime } from '../format';

export type OpenSession = (sessionId: string, at: string | null) => void;

/**
 * Loads a build's tests a page at a time, shaped like the session list's `useRunPages`: a change
 * of filter clears the rows and loads page one, and an answer to an older filter (or an older
 * page) is dropped. When a verdict changed since the last page the list is read again from the
 * start, as many rows as were asked for, so that no test falls between two pages. The search
 * waits 300 ms after the last key and is cut to the Hub's bound, so spaces or text past it load
 * nothing new.
 */
function useTestPages(build: string, status: string, q: string) {
  const [rows, setRows] = useState<TestRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [query, setQuery] = useState(() => testQuery(q));
  const call = useRef(0);
  const shown = useRef(0);
  shown.current = rows.length;

  useEffect(() => {
    const t = setTimeout(() => setQuery(testQuery(q)), 300);
    return () => clearTimeout(t);
  }, [q]);

  const load = useCallback(
    async (cursor: string | null) => {
      const mine = ++call.current;
      setLoading(true);
      try {
        const filters = { ...(status ? { status } : {}), ...(query ? { q: query } : {}) };
        let from = cursor;
        let page: TestPage;
        try {
          page = await fetchBuildTests(build, { ...filters, cursor });
        } catch (err) {
          if (!cursor || !testsChanged(err)) throw err;
          if (mine !== call.current) return;
          from = null;
          const again = (opts: { cursor: string | null; limit: number }) =>
            fetchBuildTests(build, { ...filters, ...opts });
          page = await readAgain(again, shown.current, testsChanged);
        }
        if (mine !== call.current) return;
        setRows((prev) => (from ? mergeTestPages(prev, page.tests) : page.tests));
        setNext(page.next);
        setError(null);
      } catch (err) {
        if (mine === call.current) setError(err as Error);
      } finally {
        if (mine === call.current) setLoading(false);
      }
    },
    [build, status, query],
  );

  useEffect(() => {
    // The old filter's cursor must not be sent with the new one.
    setRows([]);
    setNext(null);
    setError(null);
    void load(null);
  }, [load]);

  return { rows, loading, error, more: next ? () => load(next) : null };
}

export function TestsList({ build, onOpenSession }: { build: string; onOpenSession: OpenSession }) {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const { rows, loading, error, more } = useTestPages(build, status, search);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (testCase: string) =>
    setOpened((prev) => {
      const nextSet = new Set(prev);
      if (nextSet.has(testCase)) nextSet.delete(testCase);
      else nextSet.add(testCase);
      return nextSet;
    });

  // The whole list running as one same variant is the only time the word says nothing: under a
  // verdict or a search the rows left may share one while the build ran several.
  const showVariant = status !== '' || search.trim() !== '' || variantsDiffer(rows);

  return (
    <>
      {/* No overflow clipping here: the verdict menu hangs below the toolbar. */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <FilterPill
          label="verdict"
          value={status}
          setValue={setStatus}
          options={TEST_STATUS_FILTERS}
        />
        <Input
          icon={<IconSearch size={14} />}
          placeholder="Search test id"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
        />
      </div>
      {loading && rows.length === 0 && (
        <div aria-busy="true" className="flex flex-col gap-3 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={20} />
          ))}
        </div>
      )}
      {!loading && !error && rows.length === 0 && (
        <EmptyState
          icon={IconSearch}
          title="No tests match"
          note="Try another verdict or clear the search."
          compact
        />
      )}
      {rows.length > 0 && (
        <ul className="m-0 min-w-0 list-none p-0">
          {rows.map((row) => (
            <TestItem
              key={row.testCase}
              row={row}
              showVariant={showVariant}
              open={opened.has(row.testCase)}
              onToggle={() => toggle(row.testCase)}
              onOpenSession={onOpenSession}
            />
          ))}
        </ul>
      )}
      {error && <LoadError error={error} />}
      {more && (
        <div className="border-t border-line p-3">
          <Btn variant="secondary" size="sm" disabled={loading} onClick={() => void more()}>
            Show more
          </Btn>
        </div>
      )}
    </>
  );
}

/** The edge of a test's row: its most pressing variant (failed before running before passed). */
const EDGE_ORDER = ['error', 'busy', 'warn', 'held', 'ok'] as const;
function rowTone(row: TestRow): string | undefined {
  const tones = new Set<string>(row.variants.map((v) => verdictOf(v.status).tone));
  return EDGE_ORDER.find((t) => tones.has(t));
}

export function Verdict({ status }: { status: string }) {
  const v = verdictOf(status);
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <StatusDot color={STATE_COLOR[v.tone]} size={8} />
      <span style={status === 'failed' ? { color: 'var(--state-error-text)' } : undefined}>
        {v.word}
      </span>
    </span>
  );
}

function VariantLine({ v, showVariant }: { v: TestVariant; showVariant: boolean }) {
  const newest = newestAttempt(v);
  const attempts = attemptsWord(v.attempts.length);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary md:justify-end">
      <Verdict status={v.status} />
      {showVariant && v.variant && <span className="min-w-0 break-all font-mono">{v.variant}</span>}
      {attempts && <span>{attempts}</span>}
      {v.flaky && (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot color={STATE_COLOR.warn} size={8} />
          Flaky
        </span>
      )}
      {/* Last and of one width, so the verdicts of plain rows line up down the list. */}
      <span className="tabnum md:w-14 md:text-right">
        {newest?.durationMs != null ? formatDur(newest.durationMs) : '—'}
      </span>
    </span>
  );
}

function TestItem({
  row,
  showVariant,
  open,
  onToggle,
  onOpenSession,
}: {
  row: TestRow;
  showVariant: boolean;
  open: boolean;
  onToggle: () => void;
  onOpenSession: OpenSession;
}) {
  // A test id is any text up to 512 characters, so it is never the element's id.
  const regionId = useId();
  const words = testWords(row);
  return (
    <li className="ds-edge min-w-0 border-b border-line last:border-b-0" data-tone={rowTone(row)}>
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
            {/* The test's own words, in two lines at most; its whole id is in the opened row. */}
            <span
              className={`break-words text-[13px] font-medium leading-5 text-ink ${open ? '' : 'line-clamp-2'}`}
              title={open ? undefined : row.testCase}
            >
              {words.title}
            </span>
            {words.caption && (
              <span className="break-words text-xs leading-4 text-text-muted">{words.caption}</span>
            )}
          </span>
          <span className="flex min-w-0 flex-col gap-1 md:max-w-[50%] md:flex-none md:items-end">
            {row.variants.map((v) => (
              <VariantLine key={v.variant} v={v} showVariant={showVariant} />
            ))}
          </span>
        </span>
      </button>
      <div id={regionId} hidden={!open} className="min-w-0">
        {open && (
          <div className="flex min-w-0 flex-col gap-4 px-4 pb-4 pl-10">
            {words.title !== row.testCase && (
              <div className="break-all font-mono text-xs leading-4 text-text-muted">
                {row.testCase}
              </div>
            )}
            {row.variants.map((v) => (
              <VariantDetail
                key={v.variant}
                v={v}
                heading={row.variants.length > 1}
                onOpenSession={onOpenSession}
              />
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

export function VariantDetail({
  v,
  heading,
  narrow,
  onOpenSession,
}: {
  v: TestVariant;
  heading: boolean;
  /** In half a panel (a comparison): its sessions are at most two across. */
  narrow?: boolean;
  onOpenSession: OpenSession;
}) {
  const newest = newestAttempt(v);
  const earlier = earlierAttempts(v);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {heading && (
        <div className="text-xs font-medium leading-4 text-text-muted">
          {v.variant ? <span className="break-all font-mono">{v.variant}</span> : 'No variant'}
        </div>
      )}
      {newest && <AttemptBody attempt={newest} narrow={narrow} onOpenSession={onOpenSession} />}
      {earlier.length > 0 && (
        <details className="min-w-0">
          <summary className="cursor-pointer text-[13px] font-medium text-text-secondary">
            Earlier attempts ({earlier.length})
          </summary>
          <ol className="m-0 mt-3 flex min-w-0 list-none flex-col gap-4 p-0">
            {earlier.map((a) => (
              <li key={a.id} className="flex min-w-0 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
                  <span className="font-medium text-ink">Attempt {a.attempt}</span>
                  <Verdict status={a.status} />
                  <span title={new Date(a.startedAt).toLocaleString()}>
                    {relTime(Date.parse(a.startedAt))}
                  </span>
                  <span className="tabnum">
                    {a.durationMs != null ? formatDur(a.durationMs) : '—'}
                  </span>
                </div>
                <AttemptBody attempt={a} narrow={narrow} onOpenSession={onOpenSession} />
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

/** An attempt's sessions side by side (or why it has none), then its failure message. */
function AttemptBody({
  attempt,
  narrow,
  onOpenSession,
}: {
  attempt: TestAttempt;
  narrow?: boolean;
  onOpenSession: OpenSession;
}) {
  const none = noSessionWord(attempt);
  const message = boundedMessage(attempt.message);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {none ? (
        <div className="text-xs text-text-muted">{none}</div>
      ) : (
        <div
          className={`grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2 ${narrow ? 'lg:grid-cols-1 xl:grid-cols-2' : 'xl:grid-cols-3'}`}
        >
          {attempt.sessions.map((link) => (
            <SessionTile
              key={`${link.sessionId}:${link.role ?? ''}`}
              link={link}
              attemptStatus={attempt.status}
              onOpenSession={onOpenSession}
            />
          ))}
        </div>
      )}
      {message && (
        <pre className="m-0 max-h-48 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-control bg-inset p-3 font-mono text-xs leading-4 text-text-secondary">
          {message}
        </pre>
      )}
    </div>
  );
}

function SessionTile({
  link,
  attemptStatus,
  onOpenSession,
}: {
  link: TestSessionLink;
  attemptStatus: string;
  onOpenSession: OpenSession;
}) {
  const platform = linkPlatform(link.device.platform);
  const note = failedSessionNote(attemptStatus, link.status);
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-control border border-line p-3">
      <div className="break-words text-[13px] font-medium text-ink">{link.role ?? 'Session'}</div>
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-text-secondary">
        {platform && (
          <span className="flex-none">
            <PlatformBadge os={platform} size={14} />
          </span>
        )}
        {link.device.name ? (
          <span className="min-w-0 truncate" title={link.device.name}>
            {link.device.name}
          </span>
        ) : (
          <span className="min-w-0 truncate font-mono" title={link.sessionId}>
            {link.sessionId}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
        <Verdict status={link.status} />
        {link.from ? (
          <span title={new Date(link.from).toLocaleString()}>
            From{' '}
            {new Date(link.from).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
              hour12: false,
            })}
          </span>
        ) : (
          <span>Whole session</span>
        )}
      </div>
      {note && <div className="text-xs leading-4 text-text-muted">{note}</div>}
      <div>
        <Btn variant="secondary" size="sm" onClick={() => onOpenSession(link.sessionId, link.from)}>
          {openWord(link)}
        </Btn>
      </div>
    </div>
  );
}
