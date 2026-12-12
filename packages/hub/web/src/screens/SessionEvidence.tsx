// What one v1 session left behind for debugging (docs/adr/0026): its command timeline, the
// screenshots taken when a command failed or a step asked for one, the device's log and, when it
// was recorded, the video.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  FieldError,
  IconAlert,
  IconDownload,
  Skeleton,
  Status,
  StatusBadge,
  Toggle,
  EmptyState,
  IconCamera,
  IconMaximize,
  IconMinimize,
  IconTerm,
  STATE_COLOR,
  StatusDot,
  useEscapeToClose,
} from '../primitives';
import {
  artifactDownloadUrl,
  fetchSessionArtifacts,
  fetchSessionCrashes,
  fetchSessionTimeline,
  setSessionRecording,
} from '../api';
import { useMe } from '../LoginGate';
import type { SessionArtifact, SessionCrash, TimelineEntry, V1Session } from '../types';
import { effectLabel, hasNoEffectFinding, lastNoEffectBeforeFailure } from '../effectModel';
import { crashKindWord, crashReportLogId, firstLine, sortCrashes } from '../crashes';
import { formatDur, relTime } from '../format';
import { failureWords, manualStatus } from '../manualSessionModel';
import { NetworkPanel } from './NetworkPanel';
import { SessionPerformance } from './SessionPerformance';
import { BugReportButtons, SessionFailure } from './SessionFailure';
import { DeviceLogViewer } from './DeviceLogViewer';
import { entryIndexAt, isVerdictEntry, testEntryLabels } from '../timelineModel';
import { executionStages, type ExecutionStage, type StageState } from '../executionStages';
import type { TestEntryLabel } from '../timelineModel';
import { verdictOf } from '../testResultsModel';

const POLL_MS = 3_000;
const FULL_KEY = 'xenon.sessionPanel.full';

export const sectionHead = (title: string, note?: ReactNode) => (
  <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, margin: '0 0 8px' }}>
    <h3 style={{ margin: 0, fontSize: 14, lineHeight: '20px', fontWeight: 600 }}>{title}</h3>
    {note && <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{note}</span>}
  </div>
);

/** A command's time: milliseconds under a second (most finds and taps), else seconds to one place. */
const commandDur = (ms: number) =>
  Math.round(ms) < 1000
    ? `${Math.round(ms)} ms`
    : Math.round(ms / 100) < 600
      ? `${(ms / 1000).toFixed(1)} s`
      : formatDur(ms);

/** Appium's own log (docs/adr/0026), kept next to the device log when a session asks for it. */
export const isAppiumLog = (name: string | null | undefined) => name === 'appium-server.log';

/** An iPhone crash report from the session's span (DBG-006), stored as a device log named by the Node's crash_reports.rs (`.ips`). */
export const isCrashReport = (name: string | null | undefined) => !!name?.endsWith('.ips');

export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

/** Seconds since the session's first entry, e.g. `+12.3 s`. */
const offset = (at: string, start: number) => {
  const s = (Date.parse(at) - start) / 1000;
  return `+${s < 100 ? s.toFixed(1) : Math.round(s)} s`;
};

const failed = (e: TimelineEntry) =>
  (e.kind === 'command' && (e.status ?? 0) >= 400) || (isVerdictEntry(e) && e.name === 'failed');

/** Result of one entry: a dot and a word, never color alone. */
function Result({ entry, label }: { entry: TimelineEntry; label?: TestEntryLabel }) {
  if (entry.kind === 'step') return <span style={{ color: 'var(--text-muted)' }}>Step</span>;
  if (entry.kind === 'note') return <span style={{ color: 'var(--text-muted)' }}>Note</span>;
  // A test's end carries that test's verdict, never the session's; a start has none.
  if (entry.kind === 'test') {
    if (label?.phase === 'end' && label.verdict) {
      const v = verdictOf(label.verdict);
      return (
        <Status tone={v.tone} size="sm">
          {v.word}
        </Status>
      );
    }
    return <span style={{ color: 'var(--text-muted)' }}>Test</span>;
  }
  if (entry.kind === 'heal')
    return (
      <Status tone="warn" size="sm">
        Healed
      </Status>
    );
  if (entry.kind === 'status') {
    if (entry.name === 'passed')
      return (
        <Status tone="ok" size="sm">
          Test passed
        </Status>
      );
    if (entry.name === 'failed')
      return (
        <Status tone="error" size="sm">
          Test failed
        </Status>
      );
    return (
      <Status tone="off" size="sm">
        Ended
      </Status>
    );
  }
  const ok = (entry.status ?? 0) < 400;
  return (
    <Status tone={ok ? 'ok' : 'error'} size="sm">
      <span className="tabnum">{entry.status ?? '—'}</span>
    </Status>
  );
}

/**
 * What a checked action did to the screen (ADR-0062), under the row's status. Nothing for a
 * changed screen. A finding (no effect, mismatch) is a triangle and a word; "unknown" is plain
 * muted text, information and not an alarm.
 */
function Effect({ entry }: { entry: TimelineEntry }) {
  const text = effectLabel(entry.effect);
  if (!text) return null;
  const finding = hasNoEffectFinding(entry);
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 4,
        marginTop: 2,
        fontSize: 12,
        maxWidth: 260,
        whiteSpace: 'normal',
        color: finding ? 'var(--state-warn-text)' : 'var(--text-muted)',
      }}
    >
      {finding && <IconAlert size={12} style={{ marginTop: 2, flexShrink: 0 }} />}
      <span>{text}</span>
    </div>
  );
}

/** A screenshot artifact shown inline from a short-lived signed link. */
function Shot({ id, label, maxHeight }: { id: string; label: string; maxHeight?: number }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    artifactDownloadUrl(id)
      .then((url) => live && setSrc(url))
      .catch((err) => live && setFailure(err?.message ?? 'Could not open the screenshot'));
    return () => {
      live = false;
    };
  }, [id]);
  if (failure) return <FieldError>{failure}</FieldError>;
  if (!src) return <Skeleton height={240} />;
  return (
    <img
      src={src}
      alt={label}
      style={{
        display: 'block',
        maxHeight: maxHeight ?? '60vh',
        maxWidth: '100%',
        border: '1px solid var(--line)',
        borderRadius: 6,
        background: 'var(--surface-inset)',
      }}
    />
  );
}

const STAGE_STATE: Record<StageState, { tone: 'ok' | 'error' | 'busy' | 'off'; word: string }> = {
  done: { tone: 'ok', word: 'Done' },
  failed: { tone: 'error', word: 'Failed' },
  running: { tone: 'busy', word: 'Running' },
  not_reached: { tone: 'off', word: 'Not reached' },
};

/**
 * Where the run got to, as three stages in order (a real sequence, so numbered): the stage it
 * stopped at carries the error edge, and a stage with a timeline row opens it there. Shown only
 * while a run is going or after one failed; a clean pass needs no map.
 */
function ExecutionStages({
  stages,
  running,
  onShow,
}: {
  stages: ExecutionStage[];
  running: boolean;
  onShow: (entryId: string) => void;
}) {
  const title = running ? 'Where it is' : 'Where it stopped';
  return (
    <section aria-label={title}>
      {sectionHead(title)}
      <ol className="m-0 grid list-none grid-cols-1 divide-y divide-line overflow-hidden rounded-card border border-line p-0 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {stages.map((st, i) => {
          const state = STAGE_STATE[st.state];
          // The edge marks where the run stopped: the first failed stage only.
          const stoppedHere = st === stages.find((x) => x.state === 'failed');
          const body = (
            <>
              <span className="flex items-center gap-2 text-xs leading-4 text-text-muted">
                <span className="tabnum">{i + 1}</span>
                <span className="truncate">{st.label}</span>
              </span>
              <Status
                tone={state.tone}
                size="sm"
                style={{ color: 'var(--text-primary)', fontWeight: 500 }}
              >
                {state.word}
              </Status>
              {st.note && (
                <span
                  className="text-xs leading-4 text-text-secondary"
                  style={{
                    display: '-webkit-box',
                    WebkitBoxOrient: 'vertical',
                    WebkitLineClamp: 2,
                    overflow: 'hidden',
                    overflowWrap: 'anywhere',
                  }}
                  title={st.note}
                >
                  {st.note}
                </span>
              )}
            </>
          );
          return (
            <li
              key={st.key}
              className="ds-edge min-w-0"
              data-tone={stoppedHere ? 'error' : undefined}
              aria-current={stoppedHere ? 'step' : undefined}
            >
              {st.entryId ? (
                <button
                  type="button"
                  onClick={() => onShow(st.entryId!)}
                  title="Show in the timeline"
                  className="flex h-full w-full flex-col items-start gap-1 px-3 py-2.5 text-left transition-colors duration-150 hover:bg-inset"
                >
                  {body}
                </button>
              ) : (
                <div className="flex h-full flex-col items-start gap-1 px-3 py-2.5">{body}</div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const RESULT: Record<string, { tone: 'ok' | 'error' | 'busy' | 'off'; label: string }> = {
  success: { tone: 'ok', label: 'Passed' },
  passed: { tone: 'ok', label: 'Passed' },
  failed: { tone: 'error', label: 'Failed' },
  running: { tone: 'busy', label: 'Running' },
};

/** A fact that is also the way to its row in the timeline. */
function FactLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title="Show in the timeline"
      style={{
        background: 'none',
        border: 0,
        padding: 0,
        font: 'inherit',
        cursor: 'pointer',
        color: 'var(--text-primary)',
        textDecoration: 'underline',
        textUnderlineOffset: 3,
      }}
    >
      {children}
    </button>
  );
}

/**
 * The session in one line: its result, how long it took, its commands and heals. A count that
 * names rows of the timeline opens the timeline at the first of them.
 */
function SummaryLine({
  session,
  entries,
  onShow,
}: {
  session: V1Session;
  entries: TimelineEntry[] | null;
  onShow: (entryId: string) => void;
}) {
  const commands = (entries ?? []).filter((e) => e.kind === 'command');
  const failedCommands = commands.filter(failed);
  const heals = (entries ?? []).filter((e) => e.kind === 'heal');
  // A manual session (take control) has no result: it runs, then ends, with its stored reason.
  const manual = manualStatus(session);
  const result =
    manual === 'Ended'
      ? { tone: 'off' as const, label: 'Ended' }
      : (RESULT[session.status] ?? { tone: 'off' as const, label: 'Ended' });
  // A running session's result word already says so; only an ended one has a length.
  const facts: ReactNode[] = [];
  if (session.endedAt !== null)
    facts.push(`took ${formatDur(session.endedAt - session.startedAt)}`);
  if (manual === 'Ended' && session.failureReason) facts.push(session.failureReason);
  if (commands.length > 0)
    facts.push(
      <>
        {commands.length} {commands.length === 1 ? 'command' : 'commands'},{' '}
        {failedCommands.length > 0 ? (
          <FactLink onClick={() => onShow(failedCommands[0].id)}>
            {failedCommands.length} failed
          </FactLink>
        ) : (
          'none failed'
        )}
      </>,
    );
  if (heals.length > 0)
    facts.push(
      <FactLink onClick={() => onShow(heals[0].id)}>
        {heals.length} {heals.length === 1 ? 'self-heal' : 'self-heals'}
      </FactLink>,
    );
  return (
    <p
      className="tabnum"
      style={{
        margin: 0,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '2px 8px',
        color: 'var(--text-secondary)',
      }}
    >
      <Status tone={result.tone} style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
        {result.label}
      </Status>
      {facts.map((fact, i) => (
        <Fragment key={i}>
          <span aria-hidden="true" style={{ color: 'var(--text-muted)' }}>
            ·
          </span>
          <span>{fact}</span>
        </Fragment>
      ))}
    </p>
  );
}

/** Every screenshot of the session, failure shots and steps alike, newest last. */
function ScreenshotGallery({ shots }: { shots: SessionArtifact[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const opened = shots.find((s) => s.id === open);
  // Escape folds an open screenshot first; the next one closes the panel (useEscapeToClose
  // skips a handled key). Capture runs before the panel's own listener on window.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      setOpen(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {shots.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-pressed={open === s.id}
            onClick={() => setOpen(open === s.id ? null : s.id)}
            title={s.name}
            className={`rounded-control border p-1 text-left transition-colors duration-150 ease-out ${
              open === s.id ? 'border-ink bg-inset' : 'border-line hover:border-line-strong'
            }`}
            style={{ width: 104 }}
          >
            <Thumb id={s.id} label={s.name} />
            <span
              className="mono"
              style={{
                display: 'block',
                fontSize: 12,
                lineHeight: '16px',
                marginTop: 4,
                color: 'var(--text-muted)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {s.name}
            </span>
          </button>
        ))}
      </div>
      {opened && <Shot id={opened.id} label={opened.name} />}
    </div>
  );
}

/** A small preview of a screenshot, from the same short-lived link as the full one. */
function Thumb({ id, label }: { id: string; label: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    artifactDownloadUrl(id)
      .then((url) => live && setSrc(url))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id]);
  return src ? (
    <img
      src={src}
      alt={label}
      loading="lazy"
      style={{
        display: 'block',
        width: 94,
        height: 168,
        objectFit: 'contain',
        background: 'var(--surface-inset)',
        borderRadius: 4,
      }}
    />
  ) : (
    <Skeleton height={168} />
  );
}

/** What the session was: identifiers to quote in a ticket, never its capabilities. */
function Details({
  session,
}: {
  session: V1Session & { build?: string | null; version?: string };
}) {
  const rows: [string, ReactNode][] = [
    [
      'Session ID',
      <span className="mono" style={{ userSelect: 'all' }}>
        {session.id}
      </span>,
    ],
    ['Build', session.build ?? '—'],
    ['Device', session.deviceName ?? '—'],
    [
      'Device UDID',
      <span className="mono" style={{ userSelect: 'all' }}>
        {session.udid}
      </span>,
    ],
    [
      'Platform',
      `${session.platform === 'ios' ? 'iOS' : 'Android'}${session.version ? ` ${session.version}` : ''}`,
    ],
    ['Started', new Date(session.startedAt).toLocaleString()],
    [
      'Ended',
      session.endedAt !== null ? new Date(session.endedAt).toLocaleString() : 'Still running',
    ],
  ];
  return (
    <dl
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(110px, max-content) 1fr',
        columnGap: 16,
        rowGap: 6,
        margin: 0,
        fontSize: 13,
      }}
    >
      {rows.map(([k, v]) => (
        <Fragment key={k}>
          <dt style={{ color: 'var(--text-muted)' }}>{k}</dt>
          <dd style={{ margin: 0, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>{v}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

const RECORDING_SAID: Record<string, string> = {
  started: 'Recording',
  already_recording: 'Already recording',
  stopped: 'Stopped; the video uploads in a moment',
  not_recording: 'Nothing was recording',
};

/**
 * Start and stop recording a running session's device (ADR-0048). The Hub decides who may: the
 * session's creator, or a role that acts on others' sessions; a refusal is shown as said.
 */
function RecordingControls({ sessionId }: { sessionId: string }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = (what: 'start' | 'stop') => {
    setBusy(true);
    setError(null);
    setSessionRecording(sessionId, what)
      .then((r) => setSaid(RECORDING_SAID[r.state] ?? r.state))
      .catch((err) => {
        setSaid(null);
        setError(failureWords(err, 'Not done'));
      })
      .finally(() => setBusy(false));
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Btn variant="outline" size="sm" disabled={busy} onClick={() => act('start')}>
        Start recording
      </Btn>
      <Btn variant="outline" size="sm" disabled={busy} onClick={() => act('stop')}>
        Stop recording
      </Btn>
      {said && (
        <span role="status" className="text-xs text-text-muted">
          {said}
        </span>
      )}
      {error && <FieldError>{error}</FieldError>}
    </div>
  );
}

function CrashRow({
  crash,
  reportId,
  reportOpen,
  onOpenReport,
}: {
  crash: SessionCrash;
  /** The device log holding this crash's report, when there is one. */
  reportId: string | null;
  reportOpen: boolean;
  onOpenReport: (logId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const line = firstLine(crash.summary);
  const more = crash.summary.trim() !== line;
  return (
    <li style={{ borderTop: '1px solid var(--line)', padding: '8px 0' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px' }}>
        <span className="tabnum" style={{ color: 'var(--text-muted)' }}>
          {new Date(crash.at).toLocaleTimeString()}
        </span>
        <span style={{ fontWeight: 500 }}>{crashKindWord(crash.kind)}</span>
        <span className="mono" style={{ overflowWrap: 'anywhere' }}>
          {crash.process}
        </span>
        {crash.app === true && <span style={{ color: 'var(--text-secondary)' }}>app</span>}
        {reportId && (
          <Btn
            variant="outline"
            size="sm"
            active={reportOpen}
            aria-expanded={reportOpen}
            onClick={() => onOpenReport(reportId)}
          >
            {reportOpen ? 'Hide crash report' : 'Open crash report'}
          </Btn>
        )}
      </div>
      <button
        type="button"
        aria-expanded={open}
        disabled={!more}
        onClick={() => setOpen(!open)}
        style={{
          background: 'none',
          border: 0,
          padding: 0,
          font: 'inherit',
          textAlign: 'left',
          display: 'block',
          maxWidth: '100%',
          marginTop: 4,
          cursor: more ? 'pointer' : 'default',
          overflowWrap: 'anywhere',
          color: 'var(--text-secondary)',
        }}
      >
        {more ? (open ? '− ' : '+ ') : ''}
        {line}
      </button>
      {open && (
        <pre
          className="mono"
          style={{
            margin: '8px 0 0',
            maxHeight: 240,
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            padding: 8,
            border: '1px solid var(--line)',
            borderRadius: 6,
            fontSize: 12,
          }}
        >
          {crash.summary}
        </pre>
      )}
    </li>
  );
}

function CrashList({
  crashes,
  logs,
  openLog,
  onOpenReport,
}: {
  crashes: SessionCrash[];
  logs: SessionArtifact[] | null;
  openLog: string | null;
  onOpenReport: (logId: string) => void;
}) {
  return (
    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {crashes.map((c) => {
        const reportId = crashReportLogId(c, logs);
        return (
          <CrashRow
            key={c.id}
            crash={c}
            reportId={reportId}
            reportOpen={reportId !== null && openLog === reportId}
            onOpenReport={onOpenReport}
          />
        );
      })}
    </ul>
  );
}

export function SessionEvidence({
  session,
  onClose,
  recording,
  onInspect,
  at,
}: {
  session: V1Session & { build?: string | null; version?: string; mine?: boolean };
  /**
   * A moment on the Hub's clock (a test's start): the panel opens on the timeline with the
   * entry at or after it marked, and scrolled to once.
   */
  at?: string | null;
  onClose: () => void;
  /** The recording player, when the session was recorded. */
  recording?: ReactNode;
  /**
   * Opens the live inspector attached to this running test, read only (ADR-0042, amended
   * 2026-11-29). The Hub decides who may: the test's creator, or an admin.
   */
  onInspect?: (session: V1Session) => void;
}) {
  useEscapeToClose(onClose);
  const [entries, setEntries] = useState<TimelineEntry[] | null>(null);
  const [logs, setLogs] = useState<SessionArtifact[] | null>(null);
  const [shots, setShots] = useState<SessionArtifact[] | null>(null);
  const [crashes, setCrashes] = useState<SessionCrash[]>([]);
  const [openLog, setOpenLog] = useState<string | null>(null);
  // Set by a crash's "Open crash report": the viewer it opens is further down the tab.
  const scrollToLog = useRef(false);
  const viewerRef = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [onlyFailures, setOnlyFailures] = useState(false);
  const [onlyNoEffect, setOnlyNoEffect] = useState(false);
  // A row the failure panel's link asked for; scrolled to once the timeline tab has drawn it.
  const [jumpTo, setJumpTo] = useState<string | null>(null);
  const [openShot, setOpenShot] = useState<string | null>(null);
  // The failed command's screenshot leads the Summary: open until hidden.
  const [summaryShot, setSummaryShot] = useState(true);
  // A row the Summary pointed at: marked in the timeline, and scrolled to when it opens there.
  const [shownId, setShownId] = useState<string | null>(null);
  const [tab, setTab] = useState(at ? 'timeline' : 'summary');
  // Full width for a long log or timeline, remembered in this browser like the page's charts.
  const [full, setFullState] = useState(() => {
    try {
      return localStorage.getItem(FULL_KEY) === '1';
    } catch {
      return false;
    }
  });
  const setFull = (v: boolean) => {
    setFullState(v);
    try {
      localStorage.setItem(FULL_KEY, v ? '1' : '0');
    } catch {
      // Private mode: the choice lasts for this panel only.
    }
  };
  const running = session.status === 'running';
  const { can, me } = useMe();
  // As the Hub decides (mayInspectSession): the test's creator, or an admin with devices:control.
  const admin =
    me.role === 'org_admin' || me.role === 'platform_admin' || me.actor.type === 'bootstrap';
  const mayInspect =
    !!onInspect &&
    running &&
    ((session.mine === true && can('sessions:create')) || (admin && can('devices:control')));

  useEffect(() => {
    let live = true;
    const load = () =>
      Promise.all([
        // A session the legacy path ran has no request row, so no timeline: that is empty, not
        // an error.
        fetchSessionTimeline(session.id).catch((err) => {
          if ((err as { status?: number })?.status === 404) return [];
          throw err;
        }),
        fetchSessionArtifacts(session.id, 'device_log'),
        fetchSessionArtifacts(session.id, 'screenshot'),
        // Crashes are extra: a failed read keeps what was shown, and never fails the page.
        fetchSessionCrashes(session.id).catch(() => null),
      ])
        .then(([timeline, deviceLogs, screenshots, found]) => {
          if (!live) return;
          if (found) setCrashes(sortCrashes(found));
          setEntries(timeline);
          setLogs(deviceLogs);
          setShots(screenshots);
          setFailure(null);
        })
        .catch((err) => live && setFailure(err?.message ?? 'Could not load the timeline'));
    void load();
    // A running session grows; its device log and last screenshots arrive just after it ends.
    const timer = running ? setInterval(load, POLL_MS) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [session.id, running]);

  const start = entries && entries.length > 0 ? Date.parse(entries[0].at) : 0;
  const shown = useMemo(
    () =>
      (entries ?? []).filter(
        (e) =>
          e.kind !== 'command' ||
          (!onlyFailures && !onlyNoEffect) ||
          (onlyFailures && failed(e)) ||
          (onlyNoEffect && hasNoEffectFinding(e)),
      ),
    [entries, onlyFailures, onlyNoEffect],
  );
  const anyEffect = (entries ?? []).some((e) => e.effect);
  useEffect(() => {
    if (!jumpTo || tab !== 'timeline' || entries === null) return;
    document.getElementById(`cmd-${jumpTo}`)?.scrollIntoView({ block: 'center' });
    setJumpTo(null);
  }, [jumpTo, tab, entries, shown]);
  // Over every entry, not the filtered ones: an end takes its test from the start before it.
  const labels = useMemo(() => testEntryLabels(entries ?? []), [entries]);
  const atIndex = useMemo(() => entryIndexAt(entries ?? [], at ?? null), [entries, at]);
  const atId = shownId ?? (entries && atIndex >= 0 ? entries[atIndex].id : null);
  const atRow = useRef<HTMLTableRowElement>(null);
  // The moment's row is scrolled to when the timeline first loads, not on a running session's polls.
  const scrolledToAt = useRef(false);
  useEffect(() => {
    if (!at || scrolledToAt.current || entries === null) return;
    scrolledToAt.current = true;
    atRow.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }, [at, entries]);
  const showInTimeline = (entryId: string) => {
    setShownId(entryId);
    setTab('timeline');
  };
  useEffect(() => {
    if (tab !== 'timeline' || !shownId) return;
    // The control that asked left with the Summary: the row takes the focus it had.
    atRow.current?.focus({ preventScroll: true });
    atRow.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }, [tab, shownId]);
  const failures = (entries ?? []).filter((e) => e.kind === 'command' && failed(e)).length;
  const firstFailed = (entries ?? []).find((e) => e.kind === 'command' && failed(e));
  // A log viewer opens on its own, once; Hide then keeps it shut.
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current || !logs || logs.length === 0) return;
    autoOpened.current = true;
    // The device log opens, not Appium's or a crash report.
    setOpenLog((logs.find((l) => !isAppiumLog(l.name) && !isCrashReport(l.name)) ?? logs[0]).id);
  }, [logs]);

  useEffect(() => {
    if (!scrollToLog.current || !openLog) return;
    scrollToLog.current = false;
    viewerRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [openLog]);

  const download = (id: string) =>
    artifactDownloadUrl(id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((err) => setFailure(err?.message ?? 'Download failed'));

  const commandCount = (entries ?? []).filter((e) => e.kind === 'command').length;
  const stages = useMemo(() => {
    const all = entries ? executionStages(session, entries) : null;
    return all?.some((st) => st.state !== 'done') ? all : null;
  }, [session, entries]);
  // A tab says how much it holds once that is known. Where something went wrong the number is
  // that instead, in red beside a dot and named in words: failed commands, crashes.
  const tabs: { key: string; label: string; count?: number; alert?: string }[] = [
    { key: 'summary', label: 'Overview' },
    failures > 0
      ? { key: 'timeline', label: 'Timeline', count: failures, alert: 'failed' }
      : { key: 'timeline', label: 'Timeline', count: entries ? commandCount : undefined },
    { key: 'screens', label: 'Screenshots', count: shots?.length },
    // The recording sits with the other pictures of the run, before the text evidence.
    ...(recording ? [{ key: 'recording', label: 'Recording' }] : []),
    crashes.length > 0
      ? {
          key: 'logs',
          label: 'Logs',
          count: crashes.length,
          alert: crashes.length === 1 ? 'crash' : 'crashes',
        }
      : { key: 'logs', label: 'Logs', count: logs?.length },
    { key: 'network', label: 'Network' },
    { key: 'performance', label: 'Performance' },
  ];
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const moveTab = (from: number, step: number) => {
    const next = (from + step + tabs.length) % tabs.length;
    setTab(tabs[next].key);
    tabRefs.current[next]?.focus();
  };

  return (
    <aside
      aria-label="Session evidence"
      className={`fixed bottom-0 right-0 top-14 z-30 flex w-full flex-col overflow-hidden border-l border-line bg-raised ${
        full ? 'left-0' : 'sm:w-[640px] lg:w-[800px] xl:w-[880px]'
      }`}
      style={{ boxShadow: 'var(--shadow-menu)' }}
    >
      {/* The result edge of the row it opened from, carried into the panel's header. */}
      <header
        className="ds-edge flex-none border-b border-line px-5 pt-4"
        data-tone={manualStatus(session) === 'Ended' ? undefined : RESULT[session.status]?.tone}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              {manualStatus(session) === 'Ended' ? (
                <StatusBadge status="other" size="sm">
                  Ended
                </StatusBadge>
              ) : (
                // "Passed", as the list and the Summary say it, never the Hub's own "success".
                <StatusBadge
                  status={session.status === 'success' ? 'passed' : session.status}
                  size="sm"
                />
              )}
              {session.origin === 'manual' && (
                <span className="text-xs text-text-muted">Manual</span>
              )}
              <span className="mono text-xs text-text-muted">{session.id.slice(0, 8)}</span>
            </div>
            <h2 className="m-0 mt-1.5 truncate text-[20px] leading-7 font-semibold tracking-[-0.4px] text-ink">
              {session.name ?? `Session ${session.id.slice(0, 8)}`}
            </h2>
            <p className="m-0 mt-0.5 text-xs leading-4 text-text-muted">
              {session.deviceName ?? session.udid} · {relTime(session.startedAt)}
            </p>
            {running && can('devices:control') && <RecordingControls sessionId={session.id} />}
          </div>
          {mayInspect && (
            <Btn
              variant="secondary"
              size="sm"
              title="Read this test's element tree and check locators, without acting on it"
              onClick={() => onInspect!(session)}
            >
              Inspect (read only)
            </Btn>
          )}
          <Btn
            variant="secondary"
            size="sm"
            className="hidden sm:inline-flex"
            icon={full ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
            title={full ? 'Back to a side panel' : 'Use the full width'}
            aria-label={full ? 'Back to a side panel' : 'Use the full width'}
            aria-pressed={full}
            onClick={() => setFull(!full)}
          />
          <Btn variant="secondary" size="sm" onClick={onClose}>
            Close
          </Btn>
        </div>
        <div role="tablist" aria-label="Evidence" className="-mb-px mt-3 flex overflow-x-auto">
          {tabs.map(({ key, label, count, alert }, i) => (
            <button
              key={key}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              id={`evidence-tab-${key}`}
              type="button"
              role="tab"
              aria-selected={tab === key}
              aria-controls="evidence-panel"
              aria-label={
                count !== undefined && count > 0
                  ? `${label}, ${count.toLocaleString()}${alert ? ` ${alert}` : ''}`
                  : label
              }
              tabIndex={tab === key ? 0 : -1}
              onClick={() => setTab(key)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight') moveTab(i, 1);
                else if (e.key === 'ArrowLeft') moveTab(i, -1);
                else if (e.key === 'Home') moveTab(0, 0);
                else if (e.key === 'End') moveTab(tabs.length - 1, 0);
                else return;
                e.preventDefault();
              }}
              className={`relative inline-flex h-10 flex-none items-center gap-1.5 whitespace-nowrap px-2 text-[13px] font-medium transition-colors duration-150 ${
                tab === key ? 'text-ink' : 'text-text-muted hover:text-ink'
              }`}
            >
              {label}
              {count !== undefined && count > 0 && (
                <span
                  className={`inline-flex items-center gap-1 tabnum font-normal ${
                    alert ? 'text-state-error-text' : 'text-text-muted'
                  }`}
                >
                  {alert && <StatusDot color={STATE_COLOR.error} size={6} />}
                  {count.toLocaleString()}
                </span>
              )}
              {tab === key && <span className="absolute inset-x-1 bottom-0 h-0.5 bg-ink" />}
            </button>
          ))}
        </div>
      </header>

      <div
        id="evidence-panel"
        role="tabpanel"
        aria-labelledby={`evidence-tab-${tab}`}
        className="flex-1 overflow-y-auto px-5 py-5"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {failure && <FieldError>{failure}</FieldError>}

          {tab === 'summary' && (
            <>
              <SummaryLine session={session} entries={entries} onShow={showInTimeline} />
              {stages && (
                <ExecutionStages stages={stages} running={running} onShow={showInTimeline} />
              )}

              <SessionFailure
                sessionId={session.id}
                // A manual session's lapsed lease is not a test failure (none is filed for it).
                failed={session.status === 'failed' && session.origin !== 'manual'}
                firstFailed={firstFailed}
                commandEvidence={
                  firstFailed && (
                    <>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0' }}>
                        <Btn
                          variant="outline"
                          size="sm"
                          onClick={() => showInTimeline(firstFailed.id)}
                        >
                          Show in timeline
                        </Btn>
                        {firstFailed.screenshotArtifactId && (
                          <Btn
                            variant="outline"
                            size="sm"
                            active={summaryShot}
                            aria-expanded={summaryShot}
                            onClick={() => setSummaryShot(!summaryShot)}
                          >
                            {summaryShot ? 'Hide screenshot' : 'Screenshot'}
                          </Btn>
                        )}
                      </div>
                      {summaryShot && firstFailed.screenshotArtifactId && (
                        <Shot
                          id={firstFailed.screenshotArtifactId}
                          label={`Screen at ${firstFailed.name}`}
                          maxHeight={320}
                        />
                      )}
                    </>
                  )
                }
                lastNoEffect={lastNoEffectBeforeFailure(entries ?? [])}
                onShowStep={(id) => {
                  // The failures filter would hide the row (it did not fail); no-effect keeps it.
                  setOnlyFailures(false);
                  setTab('timeline');
                  setJumpTo(id);
                }}
              />

              {!running && <BugReportButtons sessionId={session.id} />}

              <section aria-label="Details">
                {sectionHead('Details')}
                <Details session={session} />
              </section>
            </>
          )}
          {tab === 'timeline' && (
            <>
              <section aria-label="Command timeline">
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    columnGap: 12,
                  }}
                >
                  {sectionHead(
                    'Command timeline',
                    entries
                      ? `${commandCount} ${commandCount === 1 ? 'command' : 'commands'} · ${failures} failed`
                      : undefined,
                  )}
                  <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                    <Toggle
                      checked={onlyFailures}
                      onChange={setOnlyFailures}
                      label="Failures and steps only"
                    />
                    {anyEffect && (
                      <Toggle
                        checked={onlyNoEffect}
                        onChange={setOnlyNoEffect}
                        label="No effect or mismatch only"
                      />
                    )}
                  </div>
                </div>
                {entries === null && !failure && <Skeleton height={20} />}
                {entries !== null && entries.length === 0 && (
                  <EmptyState
                    icon={IconTerm}
                    title="No commands recorded"
                    note="Sessions run through /wd/hub record every WebDriver command here."
                  />
                )}
                {shown.length > 0 && (
                  <div
                    style={{ overflowX: 'auto', border: '1px solid var(--line)', borderRadius: 12 }}
                  >
                    <table className="ds-table">
                      <thead>
                        <tr>
                          <th scope="col" className="num hidden sm:table-cell">
                            #
                          </th>
                          <th scope="col">Time</th>
                          <th scope="col">Result</th>
                          <th scope="col" style={{ width: '100%' }}>
                            Command
                          </th>
                          <th scope="col" className="num hidden sm:table-cell">
                            Took
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((e) => {
                          const label = labels.get(e.id);
                          const current = e.id === atId;
                          return (
                            <Fragment key={e.id}>
                              <tr
                                id={`cmd-${e.id}`}
                                data-tone={e.kind === 'command' && failed(e) ? 'error' : undefined}
                                title={`Command id ${e.id}`}
                                ref={current ? atRow : undefined}
                                aria-current={current ? 'true' : undefined}
                                tabIndex={e.id === shownId ? -1 : undefined}
                                style={current ? { background: 'var(--surface-inset)' } : undefined}
                              >
                                <td
                                  className="num tabnum hidden sm:table-cell"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {e.seq}
                                </td>
                                <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                                  {offset(e.at, start)}
                                </td>
                                <td style={{ whiteSpace: 'nowrap' }}>
                                  <Result entry={e} label={label} />
                                  <Effect entry={e} />
                                </td>
                                {/* The one column that gives: a long locator wraps here, so the
                                    table never grows wider than the panel. */}
                                <td style={{ overflowWrap: 'anywhere' }}>
                                  {label ? (
                                    <>
                                      <span style={{ color: 'var(--text-primary)' }}>
                                        {label.phase === 'start' ? 'Test started' : 'Test ended'}
                                      </span>
                                      {label.testCase && (
                                        // A test id may be hundreds of characters: one line, cut,
                                        // with the whole id on hover, never widening the table.
                                        <div
                                          className="mono"
                                          title={label.testCase}
                                          style={{
                                            color: 'var(--text-secondary)',
                                            wordBreak: 'break-all',
                                            display: '-webkit-box',
                                            WebkitBoxOrient: 'vertical',
                                            WebkitLineClamp: 1,
                                            overflow: 'hidden',
                                          }}
                                        >
                                          {label.testCase}
                                        </div>
                                      )}
                                      {label.suite && (
                                        <div
                                          style={{
                                            color: 'var(--text-muted)',
                                            fontSize: 12,
                                            overflowWrap: 'anywhere',
                                          }}
                                        >
                                          {label.suite}
                                        </div>
                                      )}
                                    </>
                                  ) : (
                                    <span
                                      style={{
                                        color: 'var(--text-primary)',
                                        fontWeight: e.kind === 'step' ? 600 : 400,
                                      }}
                                    >
                                      {e.kind === 'status' && e.name !== 'session ended'
                                        ? 'Test verdict'
                                        : e.name}
                                    </span>
                                  )}
                                  {!label && e.detail && (
                                    <span
                                      className="mono"
                                      style={{ color: 'var(--text-secondary)', marginLeft: 8 }}
                                    >
                                      {e.detail}
                                    </span>
                                  )}
                                  {failed(e) && e.kind === 'command' && e.error && (
                                    <div
                                      className="mono"
                                      style={{
                                        color: 'var(--state-error-text)',
                                        fontSize: 12,
                                        marginTop: 2,
                                      }}
                                    >
                                      {e.error}
                                    </div>
                                  )}
                                  {e.message && (
                                    <div
                                      className="mono"
                                      style={{
                                        color: 'var(--text-secondary)',
                                        background: 'var(--surface-inset)',
                                        borderRadius: 6,
                                        padding: '6px 8px',
                                        fontSize: 12,
                                        lineHeight: '18px',
                                        marginTop: 6,
                                        whiteSpace: 'pre-wrap',
                                        wordBreak: 'break-word',
                                        maxWidth: 640,
                                      }}
                                    >
                                      {e.message}
                                    </div>
                                  )}
                                  {failed(e) && e.kind === 'command' && (
                                    <div
                                      style={{
                                        color: 'var(--text-muted)',
                                        fontSize: 12,
                                        marginTop: 2,
                                      }}
                                    >
                                      Command id{' '}
                                      <span className="mono" style={{ userSelect: 'all' }}>
                                        {e.id}
                                      </span>
                                    </div>
                                  )}
                                  {e.kind === 'command' && (
                                    <div
                                      className="tabnum sm:hidden"
                                      style={{ color: 'var(--text-muted)', fontSize: 12 }}
                                    >
                                      Took {commandDur(e.durationMs)}
                                    </div>
                                  )}
                                  {e.screenshotArtifactId && (
                                    <div style={{ marginTop: 6, marginBottom: 2 }}>
                                      <Btn
                                        variant="outline"
                                        size="sm"
                                        active={openShot === e.id}
                                        aria-expanded={openShot === e.id}
                                        onClick={() => setOpenShot(openShot === e.id ? null : e.id)}
                                      >
                                        {openShot === e.id ? 'Hide screenshot' : 'Screenshot'}
                                      </Btn>
                                    </div>
                                  )}
                                </td>
                                <td
                                  className="num tabnum hidden sm:table-cell"
                                  style={{ whiteSpace: 'nowrap' }}
                                >
                                  {e.kind === 'command' ? commandDur(e.durationMs) : '—'}
                                </td>
                              </tr>
                              {openShot === e.id && e.screenshotArtifactId && (
                                <tr>
                                  <td colSpan={5} style={{ background: 'var(--surface-inset)' }}>
                                    <Shot
                                      id={e.screenshotArtifactId}
                                      label={`Screen at ${e.name}`}
                                    />
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
          {tab === 'screens' && (
            <>
              <section aria-label="Screenshots">
                {sectionHead(
                  'Screenshots',
                  shots && shots.length > 0 ? `${shots.length}` : undefined,
                )}
                {shots === null && !failure && <Skeleton height={20} />}
                {shots !== null && shots.length === 0 && (
                  <EmptyState
                    compact
                    icon={IconCamera}
                    title="No screenshots"
                    note={
                      running
                        ? 'One is taken when a command fails or a step asks for one.'
                        : 'No command failed with a screen to show, and no step asked for one.'
                    }
                  />
                )}
                {shots !== null && shots.length > 0 && <ScreenshotGallery shots={shots} />}
              </section>
            </>
          )}
          {tab === 'logs' && (
            <>
              {crashes.length > 0 && (
                <section aria-label="Crashes">
                  {sectionHead('Crashes', `${crashes.length}`)}
                  <CrashList
                    crashes={crashes}
                    logs={logs}
                    openLog={openLog}
                    onOpenReport={(id) => {
                      scrollToLog.current = openLog !== id;
                      setOpenLog(openLog === id ? null : id);
                    }}
                  />
                </section>
              )}
              <section aria-label="Logs">
                {sectionHead('Logs')}
                {logs === null && !failure && <Skeleton height={20} />}
                {logs !== null && logs.length === 0 && (
                  <EmptyState
                    compact
                    icon={IconTerm}
                    title={running ? 'No logs yet' : 'No logs'}
                    note={
                      running
                        ? 'The device log is stored when the session ends.'
                        : 'The device log arrives shortly after a session ends, unless the session turned it off with xenon:deviceLogs.'
                    }
                  />
                )}
                {logs !== null && logs.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <ul className="m-0 list-none divide-y divide-line rounded-card border border-line p-0">
                      {logs.map((l) => (
                        <li
                          key={l.id}
                          className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5"
                        >
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="text-[13px] font-medium leading-5 text-ink">
                              {isAppiumLog(l.name)
                                ? 'Appium log'
                                : isCrashReport(l.name)
                                  ? 'Crash report'
                                  : 'Device log'}
                            </span>
                            <span className="truncate text-xs leading-4 text-text-muted">
                              <span className="mono">{l.name}</span>
                              <span className="tabnum">, {formatSize(l.size)}</span>
                            </span>
                          </span>
                          <Btn
                            variant="outline"
                            size="sm"
                            active={openLog === l.id}
                            aria-expanded={openLog === l.id}
                            onClick={() => setOpenLog(openLog === l.id ? null : l.id)}
                          >
                            {openLog === l.id ? 'Hide' : 'View'}
                          </Btn>
                          <Btn
                            variant="outline"
                            size="sm"
                            icon={<IconDownload size={16} />}
                            onClick={() => void download(l.id)}
                          >
                            Download
                          </Btn>
                        </li>
                      ))}
                    </ul>
                    {!running && !logs.some((l) => isAppiumLog(l.name)) && (
                      <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>
                        Appium&apos;s own log is kept when a session sets{' '}
                        <span className="mono">xenon:debugLog</span> to true. Typed text, page
                        sources and credentials are masked.
                      </p>
                    )}
                    {openLog && (
                      <div ref={viewerRef}>
                        <DeviceLogViewer
                          key={openLog}
                          artifactId={openLog}
                          failedAt={firstFailed?.at}
                        />
                      </div>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
          {tab === 'network' && (
            <>
              <NetworkPanel sessionId={session.id} running={running} />
            </>
          )}
          {tab === 'performance' && (
            <>
              <SessionPerformance sessionId={session.id} running={running} />
            </>
          )}
          {tab === 'recording' && (
            <>
              {recording && (
                <section aria-label="Recording">
                  {sectionHead('Recording')}
                  {recording}
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
