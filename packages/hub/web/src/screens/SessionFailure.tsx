// Why a session failed and what to do next (docs/adr/0036): its category with a short runbook,
// the likely cause when the Hub has a provider, and the bug report.

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  FieldError,
  IconAlert,
  IconCopy,
  IconDownload,
  Skeleton,
  Status,
} from '../primitives';
import { downloadBugReport, fetchSessionFailure } from '../api';
import type { SessionFailure as Failure, TimelineEntry } from '../types';
import { sectionHead } from './SessionEvidence';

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
const commandLine = (e: TimelineEntry) =>
  [e.name, e.detail, `→ ${e.status ?? '—'}`, e.error].filter(Boolean).join(' ') +
  (e.message ? `: ${e.message}` : '');

/** Everything above as plain text, to paste into a ticket or a chat. */
function failureText(
  sessionId: string,
  data: Failure,
  label: string | null,
  firstFailed?: TimelineEntry,
): string {
  return [
    `Session ${sessionId} failed${label ? `: ${label}` : ''}`,
    data.reason && `Reason: ${data.reason}`,
    firstFailed && `First failed command: ${commandLine(firstFailed)}`,
    firstFailed && `Command id: ${firstFailed.id}`,
    data.analysis && `Likely cause (AI, check against the evidence): ${data.analysis}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function SessionFailure({
  sessionId,
  failed,
  firstFailed,
  commandEvidence,
  lastNoEffect,
  onShowStep,
}: {
  sessionId: string;
  failed: boolean;
  /** From the command timeline, when it has loaded. */
  firstFailed?: TimelineEntry;
  /** Shown under the first failed command: the way to its timeline row, and its screenshot. */
  commandEvidence?: ReactNode;
  /** The last action before the failure whose check saw no change (`xenon:actionEffect`). */
  lastNoEffect?: { entry: TimelineEntry; stepsBefore: number } | null;
  /** Opens the timeline at a command's row. */
  onShowStep?: (entryId: string) => void;
}) {
  const [data, setData] = useState<Failure | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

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
  const copy = () => {
    if (!data) return;
    void navigator.clipboard
      ?.writeText(failureText(sessionId, data, runbook?.label ?? null, firstFailed))
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      })
      .catch(() => setFailure('Could not copy: the browser did not allow it'));
  };
  return (
    <section aria-label="Why it failed">
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
        {sectionHead('Why it failed')}
        {data && (
          <Btn
            variant="secondary"
            size="sm"
            icon={<IconCopy size={14} />}
            onClick={copy}
            title="Copy the category, reason, first failed command and likely cause as text"
          >
            {copied ? 'Copied' : 'Copy'}
          </Btn>
        )}
      </div>
      {failure && <FieldError>{failure}</FieldError>}
      {!data && !failure && <Skeleton height={20} />}
      {data && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <Status tone="error" size="sm">
              {runbook ? runbook.label : 'Filing…'}
            </Status>
            {data.reason && (
              <span style={{ color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>
                {data.reason}
              </span>
            )}
          </div>
          {firstFailed && (
            <div>
              <div style={{ fontWeight: 600, fontSize: 13, margin: '4px 0' }}>
                First failed command
              </div>
              <p
                className="mono"
                style={{
                  margin: 0,
                  fontSize: 12,
                  lineHeight: '18px',
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'var(--surface-inset)',
                  color: 'var(--text-secondary)',
                  overflowWrap: 'anywhere',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {commandLine(firstFailed)}
              </p>
              {commandEvidence}
            </div>
          )}
          {lastNoEffect && (
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              <IconAlert size={12} style={{ marginRight: 4, verticalAlign: '-1px' }} />
              Last action with no effect:{' '}
              <button
                type="button"
                className="mono"
                onClick={() => onShowStep?.(lastNoEffect.entry.id)}
                style={{ textDecoration: 'underline', cursor: 'pointer', color: 'inherit' }}
              >
                step {lastNoEffect.entry.seq}, {lastNoEffect.entry.name}
              </button>
              , {lastNoEffect.stepsBefore} {lastNoEffect.stepsBefore === 1 ? 'step' : 'steps'}{' '}
              before the failure
            </p>
          )}
          {runbook && (
            <div>
              <p style={{ margin: '0 0 4px' }}>{runbook.means}</p>
              <ol
                style={{
                  margin: 0,
                  paddingLeft: 20,
                  listStyle: 'decimal',
                  color: 'var(--text-secondary)',
                }}
              >
                {runbook.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </div>
          )}
          {data.diagnosis === 'on' && (
            <div>
              <div style={{ fontWeight: 600, fontSize: 13, margin: '4px 0' }}>Likely cause</div>
              {/* Plain text: it quotes the test's own reason and locators. */}
              <p style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {data.analysis ?? 'Being worked out…'}
              </p>
              <p style={{ margin: '4px 0 0', color: 'var(--text-muted)', fontSize: 12 }}>
                From an AI model; check it against the evidence below.
              </p>
            </div>
          )}
          {data.diagnosis === 'off' && (
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)', fontSize: 12 }}>
              No likely cause: AI analysis is off. An organisation admin can turn it on in AI
              settings, which sends the failure&apos;s reason and command names, secrets removed.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

export function BugReportButtons({ sessionId }: { sessionId: string }) {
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
    <section aria-label="Bug report">
      {sectionHead('Bug report', 'One ZIP to attach to a ticket')}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Btn
          variant="outline"
          size="sm"
          icon={<IconDownload size={16} />}
          disabled={busy !== null}
          onClick={() => run('full')}
        >
          {busy === 'full' ? 'Building…' : 'Whole session'}
        </Btn>
        <Btn
          variant="outline"
          size="sm"
          icon={<IconDownload size={16} />}
          disabled={busy !== null}
          onClick={() => run('slice')}
        >
          {busy === 'slice' ? 'Building…' : 'Last 60 s'}
        </Btn>
      </div>
      {error && <FieldError>{error}</FieldError>}
    </section>
  );
}
