// Why a session failed and what to do next (docs/adr/0036): its category with a short runbook,
// the likely cause when the Hub has a provider, and the bug report.

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  FieldError,
  IconAlert,
  IconCheck,
  IconCopy,
  IconMore,
  Menu,
  Skeleton,
} from '../primitives';
import { downloadBugReport, fetchSessionFailure, fetchSessionTestCases } from '../api';
import type { SessionFailure as Failure, SessionTestCase, TimelineEntry } from '../types';
import { CARD, sectionHead } from './SessionEvidence';
import { showsReason } from '../failureModel';

interface Runbook {
  label: string;
  means: string;
  steps: string[];
}

/** One per category the Hub writes, and the plugin's retired ones older sessions still hold. */
const RUNBOOKS: Record<string, Runbook> = {
  ELEMENT_NOT_FOUND: {
    label: 'Element not found',
    means: 'A find matched nothing on the screen when the test looked.',
    steps: [
      'Open the failure screenshot: is the screen the one the test expected?',
      'If it is, the locator is out of date; Selector health shows which ones fail often.',
      'If not, the step before did not get there: add a wait for the screen, not a sleep.',
    ],
  },
  STALE_ELEMENT: {
    label: 'Stale element',
    means: 'The test used an element it found earlier, but the screen had changed since.',
    steps: [
      'Find the element again just before using it.',
      'Look for an animation, a list refresh or a restarted app between the find and its use.',
    ],
  },
  TIMEOUT: {
    label: 'Timeout',
    means: 'Something took longer than allowed, or the test stopped sending commands.',
    steps: [
      'If the session ended with “lease expired”, the client went quiet: check the test runner did not hang or crash.',
      'Otherwise compare the command durations in the timeline with the test’s timeouts.',
      'A screen that never settles (an endless animation, a video) can block reading it.',
    ],
  },
  APP_CRASH: {
    label: 'App crash',
    means: 'The app under test stopped running during the session.',
    steps: [
      'Download the device log from this session and look for the crash.',
      'Check CPU and memory just before the failure in Performance.',
    ],
  },
  APP_NOT_RESPONDING: {
    label: 'App not responding',
    means: 'The app’s main thread stopped responding (an ANR, or the system watchdog on iPhone).',
    steps: [
      'Open the Crashes section and the device log around that time.',
      'Common causes: long work on the main thread, a deadlock, slow disk or network I/O.',
    ],
  },
  PERMISSION_BLOCKED: {
    label: 'Permission blocked',
    means: 'A system dialog or alert was in the way of the command.',
    steps: [
      'Grant the permission up front (autoGrantPermissions on Android, or a capability for alerts on iOS).',
      'Or have the test accept or dismiss the dialog when it appears.',
    ],
  },
  SESSION_LOST: {
    label: 'Session lost',
    means:
      'The phone’s automation helper, the Node or the phone itself went away mid-session. Rarely the test’s fault.',
    steps: [
      'Run it again. If it keeps happening on one phone, check its cable and the Node on Lab.',
      'Look at the device’s history for disconnects around the failure.',
    ],
  },
  SESSION_NOT_STARTED: {
    label: 'Session not started',
    means: 'The lab could not start the session on the phone it was given.',
    steps: [
      'Read the reason: Appium or WebDriverAgent did not start, or the Node lacks a feature the session asked for.',
      'Check the phone is unlocked and the Node is up to date.',
    ],
  },
  SYSTEM_OVERLOAD: {
    label: 'System overload',
    means: 'The phone or the Node ran out of memory or open files.',
    steps: ['Check the Node’s health on Lab.', 'Restart the phone if it stays short of memory.'],
  },
  HUB_RESTART: {
    label: 'Hub restart',
    means: 'The Hub restarted or shut down while the session ran.',
    steps: ['Run the session again.', 'Ask whoever runs the lab to restart outside test hours.'],
  },
  WDA_FAILURE: {
    label: 'WebDriverAgent failure',
    means: 'An older category, now filed as Session lost.',
    steps: ['Run the session again.'],
  },
  XENON_COMMAND_FAILURE: {
    label: 'Xenon command failure',
    means: 'An older category, now filed as Stale element.',
    steps: ['Find the element again just before using it.'],
  },
  UNKNOWN: {
    label: 'Not recognised',
    means: 'Nothing in the failure matched a known kind.',
    steps: [
      'Read the reason and the last failed command in the timeline.',
      'A reason the test wrote itself is filed here unless it quotes a known error.',
    ],
  },
};

export const categoryLabel = (c: string | null | undefined) =>
  c ? (RUNBOOKS[c]?.label ?? RUNBOOKS.UNKNOWN!.label) : null;

/** The first failed command in one line: what was asked, and what came back. */
export const commandLine = (e: TimelineEntry) =>
  [e.name, e.detail, `→ ${e.status ?? '—'}`, e.error].filter(Boolean).join(' ') +
  (e.message ? `: ${e.message}` : '');

/** At most this many failed tests are named; the rest are counted. */
const FAILED_TESTS_SHOWN = 3;

export function SessionFailure({
  sessionId,
  failed,
  firstFailed,
  commandEvidence,
  shot,
  lastNoEffect,
  onShowStep,
}: {
  sessionId: string;
  failed: boolean;
  /** From the command timeline, when it has loaded. */
  firstFailed?: TimelineEntry;
  /** Shown under the first failed command: the way to its timeline row, and its screenshot. */
  commandEvidence?: ReactNode;
  /** The screen at the first failed command, beside it (a narrow column; under it on a phone). */
  shot?: ReactNode;
  /** The last action before the failure whose check saw no change (`xenon:actionEffect`). */
  lastNoEffect?: { entry: TimelineEntry; stepsBefore: number } | null;
  /** Opens the timeline at a command's row. */
  onShowStep?: (entryId: string) => void;
}) {
  const [data, setData] = useState<Failure | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // The tests that failed here, with the reason each gave at its end: what the test author
  // wrote is often the clearest account of the failure. Kept on the test case, not the timeline.
  const [failedTests, setFailedTests] = useState<SessionTestCase[]>([]);

  useEffect(() => {
    setFailedTests([]);
    if (!failed) return;
    let live = true;
    fetchSessionTestCases(sessionId)
      .then((all) => {
        if (!live) return;
        // One entry per test case: a test's window may close and reopen on the same session.
        // This session's own verdict first: in a test with several roles, another lane may have
        // failed it; the test case's verdict decides only a window that gave none.
        const seen = new Set<string>();
        setFailedTests(
          all.filter(
            (t) =>
              (t.windowStatus ?? t.status) === 'failed' &&
              !seen.has(t.testCaseId) &&
              !!seen.add(t.testCaseId),
          ),
        );
      })
      // Supplementary: a Hub without test cases (503) or an older one leaves the card as it was.
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [sessionId, failed]);

  useEffect(() => {
    if (!failed) return;
    let live = true;
    let tries = 0;
    // The category is filed just after the session ends, the likely cause a little later.
    const load = () =>
      fetchSessionFailure(sessionId)
        .then((v) => {
          if (!live) return;
          setData(v);
          setFailure(null);
          tries++;
          const pending = !v.category || (v.diagnosis === 'on' && !v.analysis);
          if (pending && tries < 10) timer = setTimeout(load, 3_000);
        })
        .catch((err) => {
          if (!live) return;
          if ((err as { status?: number })?.status === 404) return;
          setFailure(err?.message ?? 'Could not load why the session failed');
        });
    let timer: ReturnType<typeof setTimeout> | null = null;
    void load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, failed]);

  if (!failed) return null;
  const runbook = data?.category ? (RUNBOOKS[data.category] ?? RUNBOOKS.UNKNOWN!) : null;
  const known = !!runbook && runbook !== RUNBOOKS.UNKNOWN;
  const steps = runbook && known ? runbook.steps : [];
  // The failed command is what people paste into a ticket or a search: the copy sits on it.
  const copy = () => {
    if (!firstFailed) return;
    void navigator.clipboard
      ?.writeText(commandLine(firstFailed))
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      })
      .catch(() => setFailure('Could not copy: the browser did not allow it'));
  };
  const label = (text: string) => <p className="m-0 text-xs leading-4 text-text-muted">{text}</p>;
  return (
    <section aria-label="Why it failed">
      {sectionHead('Why it failed', undefined, undefined, 'section')}
      {failure && <FieldError>{failure}</FieldError>}
      {!data && !failure && <Skeleton height={20} />}
      {data && (
        <div
          className={`grid gap-6 p-4 sm:p-5 ${shot ? 'md:grid-cols-[minmax(0,1fr)_220px]' : ''} ${CARD}`}
        >
          <div className="flex min-w-0 flex-col gap-5">
            {/* An unrecognised category says nothing a reader can act on: the failed test and
                command lead, and the category follows as the last, quiet line. */}
            <div
              className={
                !known && (failedTests.length > 0 || firstFailed) ? 'order-last' : undefined
              }
            >
              <div className="min-w-0">
                {label('Category')}
                <p className="m-0 mt-0.5 flex flex-wrap items-baseline gap-x-2.5">
                  <span className="text-sm leading-5 font-semibold text-ink">
                    {runbook ? runbook.label : 'Filing…'}
                  </span>
                  {/* As the Hub stores it: the code the API, webhooks and filters use. */}
                  {data.category && (
                    <code className="mono text-[13px] text-text-muted">{data.category}</code>
                  )}
                </p>
                {runbook && (
                  <p className="m-0 mt-1 text-[13px] leading-5 text-text-muted">{runbook.means}</p>
                )}
                {showsReason(data.reason, {
                  knownCategory: known,
                  failedTests: failedTests.length,
                  failedCommand: !!firstFailed,
                }) && (
                  <p className="m-0 mt-1 text-[13px] leading-5 text-text-secondary [overflow-wrap:anywhere]">
                    {data.reason}
                  </p>
                )}
              </div>
            </div>

            {failedTests.length > 0 && (
              <div>
                {label(failedTests.length === 1 ? 'Failed test' : 'Failed tests')}
                <ul className="m-0 mt-1.5 flex list-none flex-col gap-2 p-0">
                  {failedTests.slice(0, FAILED_TESTS_SHOWN).map((t) => (
                    <li key={t.testCaseId} className="min-w-0">
                      <p className="mono m-0 text-[13px] leading-5 text-text-secondary [overflow-wrap:anywhere]">
                        {t.testCase}
                        {t.attempt > 1 && (
                          <span className="text-text-muted"> · attempt {t.attempt}</span>
                        )}
                      </p>
                      {/* Plain text: the test's own words. */}
                      <p
                        className={`m-0 text-sm leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] ${
                          t.message ? 'text-ink' : 'text-text-muted'
                        }`}
                      >
                        {t.message ?? 'The test gave no reason.'}
                      </p>
                    </li>
                  ))}
                </ul>
                {failedTests.length > FAILED_TESTS_SHOWN && (
                  <p className="m-0 mt-1.5 text-xs leading-4 text-text-muted">
                    and {failedTests.length - FAILED_TESTS_SHOWN} more
                  </p>
                )}
              </div>
            )}

            {firstFailed && (
              <div>
                {label('First failed command')}
                <div className="relative mt-1.5 rounded-control bg-inset py-2.5 pl-3 pr-10">
                  {/* The error in ink: the result edge and the dots already say it failed. */}
                  <p className="mono m-0 text-[13px] leading-5 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                    <span className="text-text-muted">#{firstFailed.seq}</span>{' '}
                    <span className="font-medium">{firstFailed.name}</span>
                    {firstFailed.detail && (
                      <span className="text-text-secondary"> {firstFailed.detail}</span>
                    )}{' '}
                    <span className="text-text-muted">→</span>{' '}
                    <span>
                      {[firstFailed.status ?? '—', firstFailed.error].filter(Boolean).join(' ')}
                      {firstFailed.message ? `: ${firstFailed.message}` : ''}
                    </span>
                  </p>
                  <button
                    type="button"
                    onClick={copy}
                    aria-label={copied ? 'Copied' : 'Copy command'}
                    title={copied ? 'Copied' : 'Copy command'}
                    className="absolute right-1.5 top-1.5 inline-flex h-7 w-7 items-center justify-center rounded-control text-text-muted transition-colors duration-150 ease-out hover:bg-raised hover:text-ink"
                  >
                    {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                  </button>
                  <span role="status" className="sr-only">
                    {copied ? 'Copied' : ''}
                  </span>
                </div>
                {commandEvidence}
              </div>
            )}

            {lastNoEffect && (
              <p className="m-0 text-[13px] leading-5 text-text-secondary">
                <IconAlert size={12} style={{ marginRight: 4, verticalAlign: '-1px' }} />
                Last action with no effect:{' '}
                <button
                  type="button"
                  className="mono cursor-pointer text-inherit underline"
                  onClick={() => onShowStep?.(lastNoEffect.entry.id)}
                >
                  step {lastNoEffect.entry.seq}, {lastNoEffect.entry.name}
                </button>
                , {lastNoEffect.stepsBefore} {lastNoEffect.stepsBefore === 1 ? 'step' : 'steps'}{' '}
                before the failure
              </p>
            )}

            {(steps.length > 0 || data.diagnosis === 'on') && (
              <div className="flex flex-col gap-4 border-t border-line pt-5">
                {data.diagnosis === 'on' && (
                  <div>
                    <h4 className="m-0 text-sm leading-5 font-semibold text-ink">Likely cause</h4>
                    {/* Plain text: it quotes the test's own reason and locators. */}
                    <p className="m-0 mt-1 max-w-[65ch] text-sm leading-5 whitespace-pre-wrap text-text-secondary [overflow-wrap:anywhere]">
                      {data.analysis ?? 'Being worked out…'}
                    </p>
                    <p className="m-0 mt-1 text-xs leading-4 text-text-muted">
                      From an AI model; check it against the evidence.
                    </p>
                  </div>
                )}
                {steps.length > 0 && (
                  <div>
                    <h4 className="m-0 text-sm leading-5 font-semibold text-ink">Next steps</h4>
                    <ol className="m-0 mt-1 flex list-none flex-col gap-1 p-0 text-sm leading-5 text-text-secondary">
                      {steps.map((step, i) => (
                        <li key={step} className="flex gap-2">
                          <span className="tabnum text-text-muted">{i + 1}</span>
                          <span>{step}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </div>
            )}
          </div>
          {shot && <div>{shot}</div>}
        </div>
      )}
    </section>
  );
}

/**
 * The bug report (docs/adr/0036) as one menu in the session's header: the whole session, or the
 * last 60 seconds. A failure to build it is said beside the menu.
 */
export function BugReportMenu({
  sessionId,
  compact = false,
}: {
  sessionId: string;
  /** An icon-only "More actions" trigger, for a phone's header. */
  compact?: boolean;
}) {
  const [busy, setBusy] = useState<'full' | 'slice' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (mode: 'full' | 'slice') => {
    setBusy(mode);
    setError(null);
    downloadBugReport(sessionId, mode)
      .catch((err) => setError(err?.message ?? 'Could not build the bug report'))
      .finally(() => setBusy(null));
  };
  return (
    <span className="inline-flex items-center gap-2">
      {error && (
        <span role="alert" className="text-xs leading-4 text-state-error-text">
          {error}
        </span>
      )}
      <Menu
        label={compact ? 'More actions' : 'Download report'}
        icon={compact ? <IconMore size={16} /> : undefined}
        text={compact ? undefined : busy ? 'Building report…' : 'Download report'}
        items={[
          {
            label: compact ? 'Report: whole session' : 'Whole session',
            disabled: busy !== null,
            onSelect: () => run('full'),
          },
          {
            label: compact ? 'Report: last 60 s' : 'Last 60 s',
            disabled: busy !== null,
            onSelect: () => run('slice'),
          },
        ]}
      />
    </span>
  );
}
