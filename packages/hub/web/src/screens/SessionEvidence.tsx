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
  IconChevRight,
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
import {
  crashKindWord,
  crashNote,
  crashReportLogId,
  firstLine,
  labHelper,
  sortCrashes,
} from '../crashes';
import { formatDur, relTime } from '../format';
import { sessionClock, wallTime } from '../sessionClock';
import { failureWords, manualStatus } from '../manualSessionModel';
import { NetworkPanel } from './NetworkPanel';
import { SessionPerformance } from './SessionPerformance';
import { BugReportMenu, SessionFailure } from './SessionFailure';
import { DeviceLogViewer } from './DeviceLogViewer';
import {
  entryIndexAt,
  isVerdictEntry,
  onTimeline,
  testEntryLabels,
  testLogLines,
} from '../timelineModel';
import { TestLogViewer } from './TestLogViewer';
import { executionStages, type ExecutionStage, type StageState } from '../executionStages';
import type { TestEntryLabel } from '../timelineModel';
import { verdictOf } from '../testResultsModel';

const POLL_MS = 3_000;
const FULL_KEY = 'xenon.sessionPanel.full';

/**
 * A heading in the session panel: what it holds in one muted line under it, and its own controls
 * on the right (they wrap under it on a narrow panel). A tab has one `page` heading (20px), its
 * title; everything inside a tab, and every section of the Overview, is a `section` (14px), so
 * no two headings compete.
 */
export const sectionHead = (
  title: string,
  note?: ReactNode,
  actions?: ReactNode,
  level: 'page' | 'section' = 'page',
) => (
  <div
    className={`flex flex-wrap items-end justify-between gap-x-4 gap-y-2 ${
      level === 'page' ? 'mb-3' : 'mb-2'
    }`}
  >
    <div className="min-w-0">
      {level === 'page' ? (
        <h3 className="m-0 text-[20px] leading-7 font-semibold tracking-[-0.4px] text-ink">
          {title}
        </h3>
      ) : (
        <h4 className="m-0 text-sm leading-5 font-semibold text-ink">{title}</h4>
      )}
      {note && (
        <p
          className={`m-0 mt-0.5 leading-5 text-text-muted tabnum ${
            level === 'page' ? 'text-sm' : 'text-[13px]'
          }`}
        >
          {note}
        </p>
      )}
    </div>
    {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
  </div>
);

/** The white bordered card each section's content sits in, on the panel's canvas. */
export const CARD = 'rounded-card border border-line bg-raised';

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

/** The page's one clock (`sessionClock`): every tab says a moment the same way, `1:58`. */
const clock = (at: string | number, start: number) => sessionClock(at, start);

/** A line the test wrote with `xenon: debug`: its level, if any, is in `detail`. */
const testLogNote = (e: TimelineEntry) => e.kind === 'note' && e.name === 'debug';

/** The Logs tab's open row when it is the test's own log, not a stored file. */
const TEST_LOG = 'test-log';

const failed = (e: TimelineEntry) =>
  (e.kind === 'command' && (e.status ?? 0) >= 400) || (isVerdictEntry(e) && e.name === 'failed');

/** Result of one entry: a dot and a word, never color alone. */
function Result({ entry, label }: { entry: TimelineEntry; label?: TestEntryLabel }) {
  if (entry.kind === 'step') return <span style={{ color: 'var(--text-muted)' }}>Step</span>;
  if (entry.kind === 'note') {
    // A test's log line names its level here; a warning or an error in its state's colour.
    const level = testLogNote(entry) ? entry.detail : null;
    if (level === 'error' || level === 'warn')
      return (
        <Status tone={level === 'error' ? 'error' : 'warn'} size="sm">
          {level === 'error' ? 'Error' : 'Warning'}
        </Status>
      );
    return <span style={{ color: 'var(--text-muted)' }}>Note</span>;
  }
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
      {sectionHead(title, undefined, undefined, 'section')}
      <ol
        className={`m-0 grid list-none grid-cols-1 divide-y divide-line overflow-hidden p-0 sm:grid-cols-3 sm:divide-x sm:divide-y-0 ${CARD}`}
      >
        {stages.map((st, i) => {
          // "Failed" is said by the header and the Timeline badge: here the stage that stopped
          // the run says "Stopped", and a failed run's end is just "Ended".
          const state =
            st.state === 'failed'
              ? st.key === 'ended'
                ? { tone: 'off' as const, word: 'Ended' }
                : { tone: 'error' as const, word: 'Stopped' }
              : STAGE_STATE[st.state];
          // The edge marks where the run stopped: the first failed stage only.
          const stoppedHere = st === stages.find((x) => x.state === 'failed');
          const body = (
            <>
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="tabnum text-[13px] leading-5 text-text-muted">{i + 1}</span>
                <span className="truncate text-sm leading-5 font-semibold text-ink">
                  {st.label}
                </span>
              </span>
              <span className="mt-1">
                <Status tone={state.tone} style={{ fontSize: 13, color: 'var(--text-primary)' }}>
                  {state.word}
                </Status>
              </span>
              {st.note && (
                <span
                  className="text-[13px] leading-5 text-text-muted"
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
            // The dot and word say where it failed; the red edge is kept for the header and the
            // failing command's row, so it stands out there.
            <li key={st.key} className="min-w-0" aria-current={stoppedHere ? 'step' : undefined}>
              {st.entryId ? (
                <button
                  type="button"
                  onClick={() => onShow(st.entryId!)}
                  title="Show in the timeline"
                  className="flex h-full w-full flex-col items-start gap-0.5 px-4 py-3.5 text-left transition-colors duration-150 hover:bg-canvas"
                >
                  {body}
                </button>
              ) : (
                <div className="flex h-full flex-col items-start gap-0.5 px-4 py-3.5">{body}</div>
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
  const heals = (entries ?? []).filter((e) => e.kind === 'heal');
  // A manual session (take control) has no result: it runs, then ends, with its stored reason.
  const manual = manualStatus(session);
  // The result is said by the header and the Timeline tab's badge, not a third time here.
  const facts: ReactNode[] = [];
  if (session.endedAt !== null)
    facts.push(`Took ${formatDur(session.endedAt - session.startedAt)}`);
  else facts.push(`Running for ${formatDur(Date.now() - session.startedAt)}`);
  if (manual === 'Ended' && session.failureReason) facts.push(session.failureReason);
  if (commands.length > 0)
    facts.push(
      <>
        {commands.length} {commands.length === 1 ? 'command' : 'commands'}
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
      {facts.map((fact, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <span aria-hidden="true" style={{ color: 'var(--text-muted)' }}>
              ·
            </span>
          )}
          <span>{fact}</span>
        </Fragment>
      ))}
    </p>
  );
}

/**
 * Every screenshot of the session as a grid: the failed command's first and larger, then the
 * rest newest first, each named by the timeline row it was taken at. A shot opens at full size
 * under the grid.
 */
/** A disclosure's chevron: right when shut, down when open. */
const LogChevron = ({ open }: { open: boolean }) => (
  <span
    aria-hidden="true"
    className={`inline-flex flex-none text-text-muted transition-transform duration-150 ease-out ${
      open ? 'rotate-90' : ''
    }`}
  >
    <IconChevRight size={14} />
  </span>
);

function ScreenshotGallery({
  shots,
  entries,
  start,
  onShowInTimeline,
  onDownload,
}: {
  shots: SessionArtifact[];
  entries: TimelineEntry[];
  start: number;
  onShowInTimeline: (entryId: string) => void;
  onDownload: (artifactId: string) => void;
}) {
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
  const byShot = new Map(
    entries.filter((e) => e.screenshotArtifactId).map((e) => [e.screenshotArtifactId!, e]),
  );
  const cards = shots
    .map((shot) => {
      const entry = byShot.get(shot.id);
      return { shot, entry, failed: !!entry && entry.kind === 'command' && failed(entry) };
    })
    .sort((a, b) =>
      a.failed !== b.failed ? (a.failed ? -1 : 1) : b.shot.createdAt - a.shot.createdAt,
    );
  const lead = cards[0]?.failed ? cards[0] : null;
  const others = lead ? cards.slice(1) : cards;
  const at = (c: (typeof cards)[number]) =>
    c.entry ? c.entry.at : new Date(c.shot.createdAt).toISOString();
  // A shot's name: its row number as an identifier, the command or step in words.
  const name = (c: (typeof cards)[number]) =>
    c.entry ? (
      <>
        <span className="mono text-text-muted">#{c.entry.seq}</span>{' '}
        {c.entry.kind === 'step' ? `Step: ${c.entry.name}` : c.entry.name}
      </>
    ) : (
      c.shot.name
    );
  const when = (c: (typeof cards)[number]) => (
    <>
      <span className="tabnum">{clock(at(c), start)}</span> ·{' '}
      <span className="tabnum">{new Date(at(c)).toLocaleTimeString()}</span>
    </>
  );
  // "Earlier" when every other shot was taken before the failure, as they nearly always are.
  const earlier = !!lead && others.every((c) => Date.parse(at(c)) <= Date.parse(at(lead)));
  return (
    <div className="flex flex-col gap-6">
      {lead && (
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-6">
          <figure className={`m-0 w-fit max-w-full flex-none overflow-hidden ${CARD}`}>
            <button
              type="button"
              aria-pressed={open === lead.shot.id}
              onClick={() => setOpen(open === lead.shot.id ? null : lead.shot.id)}
              title={open === lead.shot.id ? 'Hide the full size' : 'Show at full size'}
              className="block w-full bg-inset"
            >
              {/* As tall as the window allows, so its context stays in view beside it. */}
              <ShotImage
                id={lead.shot.id}
                label={lead.shot.name}
                className="block h-auto max-h-[max(320px,calc(100vh-320px))] w-auto max-w-full sm:max-w-[360px]"
              />
            </button>
          </figure>
          <div className="min-w-0 flex-1">
            <p className="m-0 text-sm leading-5 font-medium text-ink [overflow-wrap:anywhere]">
              {name(lead)}
              {lead.entry?.detail && (
                <span className="mono font-normal text-text-secondary"> {lead.entry.detail}</span>
              )}
            </p>
            {lead.entry && (
              <p className="m-0 mt-1">
                <Status tone="error" style={{ fontSize: 13, color: 'var(--text-primary)' }}>
                  {[lead.entry.status, lead.entry.error].filter(Boolean).join(' ') || 'Failed'}
                </Status>
              </p>
            )}
            <p className="m-0 mt-1 text-xs leading-4 text-text-muted">{when(lead)}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {lead.entry && (
                <Btn variant="secondary" size="sm" onClick={() => onShowInTimeline(lead.entry!.id)}>
                  Show in timeline
                </Btn>
              )}
              <Btn
                variant="secondary"
                size="sm"
                icon={<IconDownload size={14} />}
                onClick={() => onDownload(lead.shot.id)}
              >
                Download
              </Btn>
            </div>
          </div>
        </div>
      )}
      {others.length > 0 && (
        <div>
          {lead &&
            sectionHead(earlier ? 'Earlier' : 'Other screenshots', undefined, undefined, 'section')}
          {/* One size for every shot, so the captions line up whatever each screen's shape. */}
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4">
            {others.map((c) => (
              <figure key={c.shot.id} className="group m-0 min-w-0">
                <div className={`relative aspect-[9/16] overflow-hidden bg-inset ${CARD}`}>
                  <button
                    type="button"
                    aria-pressed={open === c.shot.id}
                    onClick={() => setOpen(open === c.shot.id ? null : c.shot.id)}
                    title={open === c.shot.id ? 'Hide the full size' : 'Show at full size'}
                    className="block h-full w-full"
                  >
                    <ShotImage
                      id={c.shot.id}
                      label={c.shot.name}
                      className="block h-full w-full object-cover object-top"
                    />
                  </button>
                  <div className="absolute right-2 top-2 transition-opacity duration-150 ease-out focus-within:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100">
                    <Btn
                      variant="secondary"
                      size="sm"
                      icon={<IconDownload size={14} />}
                      title="Download"
                      ariaLabel="Download"
                      onClick={() => onDownload(c.shot.id)}
                    />
                  </div>
                </div>
                <figcaption className="mt-2">
                  <p className="m-0 flex min-w-0 items-center gap-1.5 text-[13px] leading-5 text-ink">
                    {c.failed && <StatusDot color={STATE_COLOR.error} />}
                    <span className="truncate">{name(c)}</span>
                  </p>
                  <p className="m-0 mt-0.5 text-xs leading-4 text-text-muted">
                    {when(c)}
                    {c.entry && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          onClick={() => onShowInTimeline(c.entry!.id)}
                          className="text-focus hover:underline"
                        >
                          Timeline
                        </button>
                      </>
                    )}
                  </p>
                </figcaption>
              </figure>
            ))}
          </div>
        </div>
      )}
      {opened && <Shot id={opened.id} label={opened.name} />}
    </div>
  );
}

/** A screenshot at its own shape, as wide as its frame, from the same short-lived link. */
function ShotImage({
  id,
  label,
  className = 'block h-auto w-full',
}: {
  id: string;
  label: string;
  className?: string;
}) {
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
    <img src={src} alt={label} loading="lazy" className={className} />
  ) : (
    // A phone's shape while the link is fetched, so the grid does not jump.
    <div className="aspect-[9/19] w-full animate-pulse bg-inset" />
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
    ...(session.build
      ? [['Build', <span className="mono">{session.build}</span>] as [string, ReactNode]]
      : []),
    [
      'Device UDID',
      <span className="mono" style={{ userSelect: 'all' }}>
        {session.udid}
      </span>,
    ],
    // The device and platform are in the header, the length in the status line: here only
    // what a ticket needs quoted in full.
    ['Started', new Date(session.startedAt).toLocaleString()],
    // Said, since the Recording tab is then not there to say it. Which of the two is not known.
    ...(session.status !== 'running' && !session.recording
      ? [
          ['Recording', 'None stored: it was not recorded, or is no longer kept'] as [
            string,
            ReactNode,
          ],
        ]
      : []),
  ];
  // Two columns on a wide panel: the last row's cells (one or two) draw no line under them.
  const lastRow = rows.length % 2 === 0 ? 2 : 1;
  return (
    <dl className="m-0 grid border-t border-line md:grid-cols-2 md:gap-x-10">
      {rows.map(([k, v], i) => (
        <div
          key={k}
          className={`grid grid-cols-[112px_minmax(0,1fr)] gap-3 py-2.5 text-[13px] leading-5 ${
            i === rows.length - 1
              ? ''
              : i >= rows.length - lastRow
                ? 'border-b border-line md:border-b-0'
                : 'border-b border-line'
          }`}
        >
          <dt className="text-text-muted">{k}</dt>
          <dd className="m-0 min-w-0 text-ink [overflow-wrap:anywhere]">{v}</dd>
        </div>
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
  start,
  reportId,
  reportOpen,
  onOpenReport,
}: {
  crash: SessionCrash;
  start: number;
  /** The device log holding this crash's report, when there is one. */
  reportId: string | null;
  reportOpen: boolean;
  onOpenReport: (logId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const helper = labHelper(crash);
  const line = firstLine(crash.summary);
  const more = crash.summary.trim() !== line;
  return (
    <li className="border-t border-line py-2.5 first:border-t-0">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px' }}>
        <span className="tabnum" style={{ color: 'var(--text-muted)' }} title={wallTime(crash.at)}>
          {clock(crash.at, start)}
        </span>
        <span style={{ fontWeight: 500 }}>{crashKindWord(crash.kind)}</span>
        <span className="mono" style={{ overflowWrap: 'anywhere' }}>
          {crash.process}
        </span>
        {crash.app === true && <span style={{ color: 'var(--text-secondary)' }}>app</span>}
        {helper && (
          <span style={{ color: 'var(--text-secondary)' }}>
            the lab&apos;s {helper}, not the app under test
          </span>
        )}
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
  start,
  logs,
  openLog,
  onOpenReport,
}: {
  crashes: SessionCrash[];
  start: number;
  logs: SessionArtifact[] | null;
  openLog: string | null;
  onOpenReport: (logId: string) => void;
}) {
  return (
    <ul className={`m-0 list-none px-4 ${CARD}`}>
      {crashes.map((c) => {
        const reportId = crashReportLogId(c, logs);
        return (
          <CrashRow
            key={c.id}
            crash={c}
            start={start}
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
  // Whether the session kept a network capture; null when unknown (still running, or the viewer
  // may not read captures), so the tab is never marked off on a guess.
  const [captured, setCaptured] = useState<boolean | null>(null);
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
        running
          ? Promise.resolve(null)
          : fetchSessionArtifacts(session.id, 'network_capture').catch(() => null),
      ])
        .then(([timeline, deviceLogs, screenshots, found, har]) => {
          if (!live) return;
          setCaptured(har === null ? null : har.length > 0);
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

  const start = entries && entries.length > 0 ? Date.parse(entries[0].at) : session.startedAt;
  const shown = useMemo(
    () =>
      (entries ?? []).filter(
        (e) =>
          // The test's debug and info lines are its log, in the Logs tab.
          onTimeline(e) &&
          (e.kind !== 'command' ||
            (!onlyFailures && !onlyNoEffect) ||
            (onlyFailures && failed(e)) ||
            (onlyNoEffect && hasNoEffectFinding(e))),
      ),
    [entries, onlyFailures, onlyNoEffect],
  );
  const anyEffect = (entries ?? []).some((e) => e.effect);
  const testLog = useMemo(() => testLogLines(entries ?? []), [entries]);
  // The Logs tab's count: the stored files, and the test's own log when it wrote one.
  // A crash report a crash names opens from that crash; the file list leaves it out, so it is
  // never listed twice.
  const crashReports = new Set(
    crashes.map((c) => crashReportLogId(c, logs)).filter((id): id is string => id !== null),
  );
  const listedLogs = logs ? logs.filter((l) => !crashReports.has(l.id) || openLog === l.id) : null;
  const logCount = logs
    ? logs.filter((l) => !crashReports.has(l.id)).length + (testLog.length > 0 ? 1 : 0)
    : undefined;
  useEffect(() => {
    if (!jumpTo || tab !== 'timeline' || entries === null) return;
    document.getElementById(`cmd-${jumpTo}`)?.scrollIntoView({ block: 'center' });
    setJumpTo(null);
  }, [jumpTo, tab, entries, shown]);
  // Over every entry, not the filtered ones: an end takes its test from the start before it.
  const labels = useMemo(() => testEntryLabels(entries ?? []), [entries]);
  // The moment's row among those the timeline draws: a test's debug and info lines are not.
  const drawn = useMemo(() => (entries ?? []).filter(onTimeline), [entries]);
  const atIndex = useMemo(() => entryIndexAt(drawn, at ?? null), [drawn, at]);
  const atId = shownId ?? (atIndex >= 0 ? drawn[atIndex].id : null);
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
  // A passing test may wait through a few `no such element` finds: only a failed test session
  // marks its first failed command on the charts.
  const failedAt =
    session.status === 'failed' && session.origin !== 'manual' ? firstFailed?.at : undefined;
  // A log viewer opens on its own, once; Hide then keeps it shut.
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current || !logs) return;
    // The test's own log first, in its author's words; else the device log, not Appium's or a
    // crash report. The timeline and the logs load together, so the test log is known here.
    if (testLog.length > 0) {
      autoOpened.current = true;
      setOpenLog(TEST_LOG);
      return;
    }
    if (logs.length === 0) return;
    autoOpened.current = true;
    setOpenLog((logs.find((l) => !isAppiumLog(l.name) && !isCrashReport(l.name)) ?? logs[0]).id);
  }, [logs, testLog]);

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
  const appCrashes = crashes.filter((c) => !labHelper(c)).length;
  const tabs: { key: string; label: string; count?: number; alert?: string; off?: boolean }[] = [
    { key: 'summary', label: 'Overview' },
    failures > 0
      ? { key: 'timeline', label: 'Timeline', count: failures, alert: 'failed' }
      : { key: 'timeline', label: 'Timeline', count: entries ? commandCount : undefined },
    { key: 'screens', label: 'Screenshots', count: shots?.length },
    // The recording sits with the other pictures of the run, before the text evidence.
    ...(recording ? [{ key: 'recording', label: 'Recording' }] : []),
    // Only the app's crashes raise the alert: the lab's own helpers are listed, not flagged.
    appCrashes > 0
      ? {
          key: 'logs',
          label: 'Logs',
          count: appCrashes,
          alert: appCrashes === 1 ? 'crash' : 'crashes',
        }
      : { key: 'logs', label: 'Logs', count: logCount },
    { key: 'network', label: 'Network', off: captured === false },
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
      // Full width is the session's own page beside the sidebar (tokens.css .ds-panel-full).
      className={`fixed bottom-0 right-0 top-14 z-30 flex flex-col overflow-hidden border-l border-line bg-raised ${
        full ? 'ds-panel-full' : 'w-full sm:w-[640px] lg:w-[800px] xl:w-[880px]'
      }`}
      style={full ? undefined : { boxShadow: 'var(--shadow-menu)' }}
    >
      {/* The result edge of the row it opened from, carried into the panel's header. */}
      <header className="flex-none border-b border-line bg-raised px-4 pt-5 sm:px-6 lg:px-8">
        {/* The header shares the body's column, so the title and the content start together. */}
        <div className="w-full max-w-[1000px]">
          <div className="flex flex-wrap items-start gap-3 sm:flex-nowrap">
            <div
              className="ds-edge order-2 min-w-0 basis-full pl-3 sm:order-none sm:basis-auto sm:flex-1"
              data-tone={
                manualStatus(session) === 'Ended' ? undefined : RESULT[session.status]?.tone
              }
            >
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
              <h2 className="m-0 mt-1.5 text-[20px] [overflow-wrap:anywhere] sm:truncate leading-7 font-semibold tracking-[-0.4px] text-ink">
                {session.name ?? `Session ${session.id.slice(0, 8)}`}
              </h2>
              <p className="m-0 mt-0.5 text-[13px] leading-5 text-text-muted">
                {session.deviceName ?? session.udid} ·{' '}
                {session.platform === 'ios' ? 'iOS' : 'Android'}
                {session.version ? ` ${session.version}` : ''} · {relTime(session.startedAt)}
              </p>
              {running && can('devices:control') && <RecordingControls sessionId={session.id} />}
            </div>
            {/* On a phone the actions give the title the width: they sit above it, the report
                in the "More actions" menu. */}
            <span className="order-1 ml-auto flex items-center gap-2 sm:order-none sm:ml-0">
              {!running && (
                <>
                  <span className="hidden sm:inline-flex">
                    <BugReportMenu sessionId={session.id} />
                  </span>
                  <span className="sm:hidden">
                    <BugReportMenu sessionId={session.id} compact />
                  </span>
                </>
              )}
              {mayInspect && (
                <Btn
                  className="hidden sm:inline-flex"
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
            </span>
          </div>
          <div
            role="tablist"
            aria-label="Evidence"
            className="-mb-px mt-4 flex gap-5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabs.map(({ key, label, count, alert, off }, i) => (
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
                className={`relative inline-flex h-10 flex-none items-center gap-1.5 whitespace-nowrap text-[13px] font-medium transition-colors duration-150 ${
                  tab === key ? 'text-ink' : 'text-text-muted hover:text-ink'
                }`}
              >
                {label}
                {off && <span className="font-normal text-text-muted">(off)</span>}
                {count !== undefined && count > 0 && (
                  <span className="inline-flex items-center gap-1 tabnum font-normal text-text-muted">
                    {alert && <StatusDot color={STATE_COLOR.error} size={6} />}
                    {count.toLocaleString()}
                    {alert && ` ${alert}`}
                  </span>
                )}
                {tab === key && <span className="absolute inset-x-0 bottom-0 h-0.5 bg-ink" />}
              </button>
            ))}
          </div>
        </div>
      </header>

      <div
        id="evidence-panel"
        role="tabpanel"
        aria-labelledby={`evidence-tab-${tab}`}
        className="flex-1 overflow-y-auto bg-canvas px-4 py-6 sm:px-6 lg:px-8"
      >
        {/* The page's own column, one width on every tab and set under the tab strip, so
            switching tabs never moves the content: as wide as a reader takes in at once. */}
        <div className="flex w-full max-w-[1000px] flex-col gap-8">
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
                    <div className="mt-3">
                      <Btn
                        variant="secondary"
                        size="sm"
                        onClick={() => showInTimeline(firstFailed.id)}
                      >
                        Show in timeline
                      </Btn>
                    </div>
                  )
                }
                shot={
                  firstFailed?.screenshotArtifactId && (
                    <figure className="m-0 w-[168px]">
                      <button
                        type="button"
                        onClick={() => setTab('screens')}
                        aria-label="Open the screenshots"
                        className="block w-full overflow-hidden rounded-card border border-line bg-inset transition-colors duration-150 ease-out hover:border-line-control"
                      >
                        <ShotImage
                          id={firstFailed.screenshotArtifactId}
                          label={`Screen at ${firstFailed.name}`}
                        />
                      </button>
                      <figcaption className="mt-2 text-[13px] leading-5 text-text-secondary">
                        At <span className="mono">#{firstFailed.seq}</span> {firstFailed.name},{' '}
                        <span className="tabnum" title={wallTime(firstFailed.at)}>
                          {clock(firstFailed.at, start)}
                        </span>
                      </figcaption>
                    </figure>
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

              <section aria-label="Details">
                {sectionHead('Details', undefined, undefined, 'section')}
                <Details session={session} />
              </section>
            </>
          )}
          {tab === 'timeline' && (
            <>
              <section aria-label="Command timeline">
                {sectionHead(
                  'Command timeline',
                  entries
                    ? // The failures are counted on the tab, not again here.
                      `${commandCount} ${commandCount === 1 ? 'command' : 'commands'}`
                    : undefined,
                  <>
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
                  </>,
                )}
                {entries === null && !failure && <Skeleton height={20} />}
                {entries !== null && entries.length === 0 && (
                  <EmptyState
                    icon={IconTerm}
                    title="No commands recorded"
                    note="Sessions run through /wd/hub record every WebDriver command here."
                  />
                )}
                {shown.length > 0 && (
                  <div className={`overflow-x-auto ${CARD}`}>
                    <table className="ds-table">
                      <thead>
                        <tr>
                          <th scope="col" className="num hidden sm:table-cell">
                            #
                          </th>
                          <th scope="col">Time</th>
                          <th scope="col" className="hidden sm:table-cell">
                            Result
                          </th>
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
                          const bad = failed(e);
                          // The error opens under its row, across the columns, as one block.
                          const detail = bad && e.kind === 'command';
                          // Only the failing command carries the edge: a passing row's green
                          // dot already says so, and one red edge stands out in a long run.
                          const tone = detail ? 'error' : undefined;
                          return (
                            <Fragment key={e.id}>
                              <tr
                                id={`cmd-${e.id}`}
                                data-tone={tone}
                                title={`Command id ${e.id}`}
                                ref={current ? atRow : undefined}
                                aria-current={current ? 'true' : undefined}
                                tabIndex={e.id === shownId ? -1 : undefined}
                                className={`${detail ? 'ds-continued' : ''} ${
                                  e.kind === 'step' ? 'ds-band' : ''
                                }`}
                                style={current ? { background: 'var(--surface-inset)' } : undefined}
                              >
                                <td
                                  className="num tabnum hidden sm:table-cell"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {e.seq}
                                </td>
                                {/* On a phone the result sits under the time, so the command
                                    keeps the width. */}
                                <td style={{ whiteSpace: 'nowrap' }}>
                                  <span className="tabnum" title={wallTime(e.at)}>
                                    {clock(e.at, start)}
                                  </span>
                                  <div className="sm:hidden">
                                    <Result entry={e} label={label} />
                                  </div>
                                </td>
                                <td
                                  className="hidden sm:table-cell"
                                  style={{ whiteSpace: 'nowrap' }}
                                >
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
                                      className={e.kind === 'command' ? 'mono' : undefined}
                                      style={{
                                        color: 'var(--text-primary)',
                                        fontWeight: e.kind === 'step' || bad ? 500 : 400,
                                      }}
                                    >
                                      {e.kind === 'status' && e.name !== 'session ended'
                                        ? 'Test verdict'
                                        : testLogNote(e)
                                          ? 'Test log'
                                          : e.name}
                                    </span>
                                  )}
                                  {!label && e.detail && !testLogNote(e) && (
                                    <span
                                      className="mono"
                                      style={{ color: 'var(--text-secondary)', marginLeft: 8 }}
                                    >
                                      {e.detail}
                                    </span>
                                  )}
                                  {/* A note's text, a heal's tier, a step's screenshot error: what
                                      a failed command says goes in the row under it instead. */}
                                  {e.message && !detail && (
                                    <p className="mono m-0 mt-1 max-w-[640px] text-xs leading-[18px] whitespace-pre-wrap text-text-secondary [overflow-wrap:anywhere]">
                                      {e.message}
                                    </p>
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
                                  {e.kind === 'command' ? commandDur(e.durationMs) : ''}
                                </td>
                              </tr>
                              {detail && (
                                <tr data-tone="error">
                                  <td className="hidden sm:table-cell" />
                                  <td colSpan={4} style={{ paddingTop: 0, paddingBottom: 12 }}>
                                    {e.error && (
                                      <p className="m-0 text-[13px] leading-5 font-medium text-ink">
                                        {/* The code is in the Result column already. */}
                                        {e.error}
                                      </p>
                                    )}
                                    {e.message && (
                                      <pre className="mono m-0 mt-1 text-xs leading-5 whitespace-pre-wrap text-text-secondary [overflow-wrap:anywhere]">
                                        {e.message}
                                      </pre>
                                    )}
                                    <p className="m-0 mt-2 text-xs leading-4 text-text-muted">
                                      Command id <span className="mono select-all">{e.id}</span>
                                    </p>
                                  </td>
                                </tr>
                              )}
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
                {sectionHead('Screenshots')}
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
                {shots !== null && shots.length > 0 && (
                  <ScreenshotGallery
                    shots={shots}
                    entries={entries ?? []}
                    start={start}
                    onShowInTimeline={showInTimeline}
                    onDownload={(id) => void download(id)}
                  />
                )}
              </section>
            </>
          )}
          {tab === 'logs' && (
            <>
              {sectionHead('Logs', logCount ? `${logCount} from the session` : undefined)}
              {crashes.length > 0 && (
                <section aria-label="Crashes" className="mb-6">
                  {sectionHead(
                    'Crashes',
                    crashNote(crashes.length, crashes.length - appCrashes),
                    undefined,
                    'section',
                  )}
                  <CrashList
                    crashes={crashes}
                    start={start}
                    logs={logs}
                    openLog={openLog}
                    onOpenReport={(id) => {
                      scrollToLog.current = openLog !== id;
                      setOpenLog(openLog === id ? null : id);
                    }}
                  />
                </section>
              )}
              <section aria-label="Log files">
                {crashes.length > 0 && sectionHead('Files', undefined, undefined, 'section')}
                {logs === null && !failure && <Skeleton height={20} />}
                {logs !== null && logCount === 0 && (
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
                {logs !== null && !!logCount && (
                  <div className="flex flex-col gap-3">
                    <ul className={`m-0 list-none overflow-hidden p-0 ${CARD}`}>
                      {testLog.length > 0 && (
                        <li>
                          {/* The whole row opens and closes its log; the chevron says which. */}
                          <button
                            type="button"
                            aria-expanded={openLog === TEST_LOG}
                            onClick={() => setOpenLog(openLog === TEST_LOG ? null : TEST_LOG)}
                            className="flex min-w-0 flex-1 items-center gap-2 bg-transparent py-2.5 pl-3 pr-2 text-left text-[13px] leading-5 transition-colors duration-150 ease-out hover:bg-canvas w-full pr-4"
                          >
                            <LogChevron open={openLog === TEST_LOG} />
                            <span className="min-w-0 flex-1 truncate">
                              <span className="font-medium text-ink">Test log</span>
                              <span className="text-text-faint"> · </span>
                              <span className="tabnum text-text-muted">
                                {testLog.length} {testLog.length === 1 ? 'line' : 'lines'} the test
                                wrote
                              </span>
                            </span>
                          </button>
                          {openLog === TEST_LOG && (
                            <div className="border-t border-line px-4 pb-4 pt-3">
                              <TestLogViewer
                                lines={testLog}
                                start={start}
                                onShowInTimeline={showInTimeline}
                              />
                            </div>
                          )}
                        </li>
                      )}
                      {(listedLogs ?? []).map((l, i) => (
                        <li
                          key={l.id}
                          className={
                            i > 0 || testLog.length > 0 ? 'border-t border-line' : undefined
                          }
                        >
                          <div className="flex items-center pr-2">
                            <button
                              type="button"
                              aria-expanded={openLog === l.id}
                              onClick={() => setOpenLog(openLog === l.id ? null : l.id)}
                              className="flex min-w-0 flex-1 items-center gap-2 bg-transparent py-2.5 pl-3 pr-2 text-left text-[13px] leading-5 transition-colors duration-150 ease-out hover:bg-canvas"
                            >
                              <LogChevron open={openLog === l.id} />
                              <span className="min-w-0 flex-1 truncate">
                                <span className="font-medium text-ink">
                                  {isAppiumLog(l.name)
                                    ? 'Appium log'
                                    : isCrashReport(l.name)
                                      ? 'Crash report'
                                      : 'Device log'}
                                </span>
                                <span className="text-text-faint"> · </span>
                                <span className="mono text-text-secondary">{l.name}</span>
                                <span className="text-text-faint"> · </span>
                                <span className="tabnum text-text-muted">{formatSize(l.size)}</span>
                              </span>
                            </button>
                            <Btn
                              variant="ghost"
                              size="sm"
                              icon={<IconDownload size={14} />}
                              title={`Download ${l.name}`}
                              onClick={() => void download(l.id)}
                            />
                          </div>
                          {openLog === l.id && (
                            <div ref={viewerRef} className="border-t border-line px-4 pb-4 pt-3">
                              <DeviceLogViewer
                                key={openLog}
                                artifactId={openLog}
                                failedAt={firstFailed?.at}
                              />
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                    {/* Only a session with a timeline (run through /wd/hub) can write one. */}
                    {!running && !!entries?.length && testLog.length === 0 && (
                      <p className="m-0 text-xs leading-4 text-text-muted">
                        A test writes its own log here with{' '}
                        <span className="mono">xenon: debug</span>, and a level of debug, info, warn
                        or error.
                      </p>
                    )}
                    {!running && !logs.some((l) => isAppiumLog(l.name)) && (
                      <p className="m-0 text-xs leading-4 text-text-muted">
                        Appium&apos;s own log is kept when a session sets{' '}
                        <span className="mono">xenon:debugLog</span> to true. Typed text, page
                        sources and credentials are masked.
                      </p>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
          {tab === 'network' && (
            <>
              <NetworkPanel
                sessionId={session.id}
                running={running}
                udid={session.udid}
                captureCa={session.captureCa ?? null}
              />
            </>
          )}
          {tab === 'performance' && (
            <>
              <SessionPerformance
                sessionId={session.id}
                running={running}
                failedAt={failedAt}
                sessionStart={start}
              />
            </>
          )}
          {tab === 'recording' && (
            <>{recording && <section aria-label="Recording">{recording}</section>}</>
          )}
        </div>
      </div>
    </aside>
  );
}
