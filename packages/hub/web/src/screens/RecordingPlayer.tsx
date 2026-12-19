// A session's recording with its marks and bookmarks (docs/adr/0037). Every time is on the Hub's
// clock: a part starts at its first frame, so the moment on screen is the part's start plus the
// player's position. Marks are drawn over the picture; "Burn marks into a copy" asks the Hub for a
// copy with them burned in (ADR-0048). The controls drive the real <video> element; the list
// beside it joins the Hub's marks and bookmarks with the timeline's steps and failing command.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  Btn,
  FieldError,
  IconDownload,
  IconMaximize,
  IconMinimize,
  IconPause,
  IconMore,
  IconPlay,
  Menu,
  Segmented,
  Skeleton,
  StatusDot,
} from '../primitives';
import {
  addRecordingBookmark,
  addRecordingMark,
  artifactDownloadUrl,
  clearRecordingMarks,
  downloadBurnedRecording,
  downloadProofBundle,
  fetchSessionRecording,
  fetchSessionTimeline,
  removeRecordingItem,
} from '../api';
import type {
  RecordingBookmark,
  RecordingMark,
  RecordingView,
  TimelineEntry,
  V1Session,
} from '../types';
import { CARD, formatSize, sectionHead } from './SessionEvidence';
import { SideBySide } from './SideBySide';
import { failureWords } from '../manualSessionModel';
import { partAt } from '../timelineModel';
import { sessionClock, wallTime } from '../sessionClock';

type Tool = 'none' | 'rect' | 'circle' | 'arrow';
type DrawTool = Exclude<Tool, 'none'>;
const TOOLS: { tool: DrawTool; label: string }[] = [
  { tool: 'rect', label: 'Box' },
  { tool: 'circle', label: 'Circle' },
  { tool: 'arrow', label: 'Arrow' },
];

// The picture's tallest outside full screen: the page header, tabs and heading (about 330px) and the
// control row stay in a 900px-tall window, never shorter than a phone is legible.
const MAX_PICTURE_H = 'max(280px, calc(100vh - 420px))';
// A mark's default colour: its own data, and not the red that means failure on this page.
const DEFAULT_MARK_COLOR = '#facc15';

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The picture's box inside the video element (object-fit: contain), in element pixels. */
export function pictureBox(v: HTMLVideoElement | null) {
  if (!v || !v.videoWidth || !v.videoHeight) return null;
  const scale = Math.min(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
  const w = v.videoWidth * scale;
  const h = v.videoHeight * scale;
  return { left: (v.clientWidth - w) / 2, top: (v.clientHeight - h) / 2, width: w, height: h };
}

export function Shape({ mark, w, h }: { mark: RecordingMark; w: number; h: number }) {
  const g = mark.geometry;
  const x = g.x * w;
  const y = g.y * h;
  const dw = (g.w ?? 0) * w;
  const dh = (g.h ?? 0) * h;
  const stroke = { stroke: mark.color, strokeWidth: 3, fill: 'none' } as const;
  switch (mark.shape) {
    case 'rect':
      return (
        <rect
          x={Math.min(x, x + dw)}
          y={Math.min(y, y + dh)}
          width={Math.abs(dw)}
          height={Math.abs(dh)}
          {...stroke}
        />
      );
    case 'circle':
      return <ellipse cx={x} cy={y} rx={Math.abs(dw)} ry={Math.abs(dh)} {...stroke} />;
    case 'arrow': {
      const angle = Math.atan2(dh, dw);
      const tip = { x: x + dw, y: y + dh };
      const head = (a: number) =>
        `${tip.x - 14 * Math.cos(angle - a)},${tip.y - 14 * Math.sin(angle - a)}`;
      return (
        <g {...stroke}>
          <line x1={x} y1={y} x2={tip.x} y2={tip.y} />
          <polyline points={`${head(0.45)} ${tip.x},${tip.y} ${head(-0.45)}`} />
        </g>
      );
    }
    case 'freehand':
      return (
        <polyline
          points={(g.points ?? []).map(([px, py]) => `${px * w},${py * h}`).join(' ')}
          {...stroke}
        />
      );
    case 'text':
      return (
        <text x={x} y={y} fill={mark.color} fontSize={18} fontWeight={600}>
          {mark.text}
        </text>
      );
  }
}

const SPEEDS = [0.5, 1, 1.5, 2] as const;

const MARK_WORDS: Record<RecordingMark['shape'], string> = {
  rect: 'Box',
  circle: 'Circle',
  arrow: 'Arrow',
  freehand: 'Drawing',
  text: 'Text',
};

/** One row of "Marks and bookmarks": a moment on the Hub's clock and what happened there. */
type Moment =
  | { kind: 'failed'; key: string; at: string; entry: TimelineEntry }
  | { kind: 'step'; key: string; at: string; entry: TimelineEntry }
  | { kind: 'bookmark'; key: string; at: string; bookmark: RecordingBookmark }
  | { kind: 'mark'; key: string; at: string; mark: RecordingMark };

/** Keys the player answers are left to these: typing, choosing, and the scrubber's own arrows. */
const typingIn = (el: HTMLElement) =>
  !!el.closest('input:not([type="range"]), textarea, select, [contenteditable="true"]');

export function Player({
  session,
  startAt,
}: {
  session: V1Session;
  /** A moment on the Hub's clock to open at (a test's start), applied once. */
  startAt?: string | null;
}) {
  const [view, setView] = useState<RecordingView | null>(null);
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [part, setPart] = useState(0);
  const [src, setSrc] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [full, setFull] = useState(false);
  const [tool, setTool] = useState<Tool>('none');
  // A mark's colour is the mark's own data, sent to the Hub and burned into copies; not chrome.
  const [color, setColor] = useState(DEFAULT_MARK_COLOR);
  /** The picture's width over its height, once known: sizes the card to hug the phone. */
  const [aspect, setAspect] = useState<number | null>(null);
  const [draft, setDraft] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(
    null,
  );
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [sideBySide, setSideBySide] = useState(false);
  const [, setLayout] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const bookmarkInput = useRef<HTMLInputElement>(null);
  const resumeAt = useRef(0);
  const resumePlaying = useRef(false);
  const renewed = useRef(0);
  const seekTo = useRef<number | null>(null);

  const load = useCallback(
    () =>
      fetchSessionRecording(session.id)
        .then((v) => {
          setView(v);
          setFailure(null);
        })
        .catch((err) => setFailure(err?.message ?? 'Could not load the recording')),
    [session.id],
  );
  // A running session's recording arrives after it ends: look again when its status changes.
  useEffect(() => {
    void load();
  }, [load, session.status]);

  // Steps and the failing command, for the list and the scrubber. A session without a timeline
  // (take control) has none, which is not an error here.
  useEffect(() => {
    let live = true;
    fetchSessionTimeline(session.id)
      .then((list) => live && setEntries(list))
      .catch(() => live && setEntries([]));
    return () => {
      live = false;
    };
  }, [session.id, session.status]);

  const file = view?.parts[part] ?? null;
  useEffect(() => {
    if (!file) return;
    let live = true;
    setSrc(null);
    setDuration(0);
    setPlaying(false);
    resumeAt.current = seekTo.current ?? 0;
    seekTo.current = null;
    artifactDownloadUrl(file.artifactId)
      .then((url) => live && setSrc(url))
      .catch((err) => live && setFailure(err?.message ?? 'Could not open the recording'));
    return () => {
      live = false;
    };
  }, [file?.artifactId]);

  // Opening at a moment. `seek` cannot do it before the first metadata, so this sets what the
  // file effect and onLoadedMetadata carry. It must stay after the file effect: on the render
  // where `view` arrives that effect resets `resumeAt` for part 0, and this then overrides it.
  // Once only: `view` is fetched again after every mark or bookmark.
  const startedAt = useRef(false);
  useEffect(() => {
    if (startedAt.current || !startAt || !view) return;
    const target = partAt(view.parts, startAt);
    if (!target) return;
    startedAt.current = true;
    resumeAt.current = target.offset;
    if (target.index !== part) {
      // Only when the part changes: the new part's file effect consumes it. Left set on the same
      // part, a later click on another part would open at this offset.
      seekTo.current = target.offset;
      setPart(target.index);
    } else if (video.current && video.current.readyState >= 1) {
      video.current.currentTime = target.offset;
      setPosition(target.offset);
    }
  }, [view, startAt]);

  // The marks are drawn over the picture's box, so redraw whenever the video's box changes: the
  // window, the panel's width, the list moving beside or under the player, full screen.
  useEffect(() => {
    const bump = () => setLayout((n) => n + 1);
    window.addEventListener('resize', bump);
    const onFull = () => {
      setFull(!!stage.current && document.fullscreenElement === stage.current);
      bump();
    };
    document.addEventListener('fullscreenchange', onFull);
    const v = video.current;
    const observer = v && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(bump) : null;
    if (v) observer?.observe(v);
    return () => {
      window.removeEventListener('resize', bump);
      document.removeEventListener('fullscreenchange', onFull);
      observer?.disconnect();
    };
  }, [src]);

  // The link to storage is short-lived: on a failure get a new one and carry on from there.
  const onVideoError = () => {
    if (!file) return;
    const now = Date.now();
    if (now - renewed.current < 5000) {
      setFailure('The recording could not be played.');
      return;
    }
    renewed.current = now;
    resumeAt.current = video.current?.currentTime ?? 0;
    resumePlaying.current = video.current ? !video.current.paused : false;
    artifactDownloadUrl(file.artifactId)
      .then(setSrc)
      .catch((err) => setFailure(err?.message ?? 'Could not open the recording'));
  };

  const partStart = file ? Date.parse(file.startedAt) : 0;
  const now = partStart + position * 1000;
  const showing = useMemo(
    () =>
      (view?.marks ?? []).filter((m) => {
        const at = Date.parse(m.at);
        const end = m.endAt ? Date.parse(m.endAt) : Infinity;
        return at <= now && now < end;
      }),
    [view?.marks, now],
  );

  // The panel's rule for the failure: the first command answered 400 or more, and only when the
  // session failed (a passing test may wait through a few `no such element` finds). A manual
  // session's lapsed lease is not a test failure.
  const failedEntry =
    session.status === 'failed' && session.origin !== 'manual'
      ? entries.find((e) => e.kind === 'command' && (e.status ?? 0) >= 400)
      : undefined;
  const moments = useMemo<Moment[]>(() => {
    if (!view) return [];
    // `xenon: bookmark` also writes a step; its bookmark row says the same.
    const bookmarked = new Set(view.bookmarks.map((b) => `bookmark: ${b.label.trim()}`));
    const list: Moment[] = [
      ...entries
        .filter((e) => e.kind === 'step' && !bookmarked.has(e.name))
        .map((e): Moment => ({ kind: 'step', key: `s${e.id}`, at: e.at, entry: e })),
      ...view.bookmarks.map(
        (b): Moment => ({ kind: 'bookmark', key: `b${b.id}`, at: b.at, bookmark: b }),
      ),
      ...view.marks.map((m): Moment => ({ kind: 'mark', key: `m${m.id}`, at: m.at, mark: m })),
    ];
    if (failedEntry) {
      list.push({
        kind: 'failed',
        key: `f${failedEntry.id}`,
        at: failedEntry.at,
        entry: failedEntry,
      });
    }
    return list.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }, [view, entries, failedEntry]);

  /** Where a moment falls on this part's scrubber, as a percentage, or null when it is not on it. */
  const onScrubber = (at: string): number | null => {
    if (!view || !(duration > 0) || !Number.isFinite(duration)) return null;
    const first = view.parts[0];
    if (!first || Date.parse(at) < Date.parse(first.startedAt)) return null;
    const target = partAt(view.parts, at);
    if (!target || target.index !== part || target.offset > duration) return null;
    return (target.offset / duration) * 100;
  };

  /** Seek to a moment on the Hub's clock, switching part if another one shows it. */
  const seek = (at: string) => {
    if (!view) return;
    const target = partAt(view.parts, at);
    if (!target) return;
    const { index, offset } = target;
    if (index === part && video.current) {
      video.current.currentTime = offset;
      setPosition(offset);
    } else {
      seekTo.current = offset;
      setPart(index);
    }
  };

  const togglePlay = () => {
    const v = video.current;
    if (!v) return;
    if (v.paused || v.ended) void v.play().catch(() => undefined);
    else v.pause();
  };
  const canFull = typeof document !== 'undefined' && !!document.fullscreenEnabled;
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void stage.current?.requestFullscreen().catch(() => undefined);
  };
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (e.metaKey || e.ctrlKey || e.altKey || typingIn(target)) return;
    const v = video.current;
    if (!v) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === ' ' || key === 'k') {
      // A focused button answers Space itself.
      if (key === ' ' && target.closest('button')) return;
      e.preventDefault();
      togglePlay();
    } else if (key === 'b') {
      e.preventDefault();
      v.pause();
      bookmarkInput.current?.focus();
    } else if (key === 'f' && canFull) {
      e.preventDefault();
      toggleFull();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault();
      const step = key === 'ArrowLeft' ? -5 : 5;
      v.currentTime = Math.max(0, Math.min(v.duration || Infinity, v.currentTime + step));
      setPosition(v.currentTime);
    }
  };

  const act = (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    work()
      .then(load)
      // The Hub's sentence when it refuses (another person's unkept manual session).
      .catch((err) => setError(failureWords(err, 'Not saved')))
      .finally(() => setBusy(false));
  };

  const box = pictureBox(video.current);
  const pointAt = (e: ReactPointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  };
  const onDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (tool === 'none') return;
    video.current?.pause();
    const p = pointAt(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraft({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
  };
  const onMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!draft) return;
    const p = pointAt(e);
    setDraft({ ...draft, x1: p.x, y1: p.y });
  };
  const onUp = () => {
    if (!draft || tool === 'none' || !file) return;
    const d = draft;
    setDraft(null);
    if (Math.abs(d.x1 - d.x0) < 0.01 && Math.abs(d.y1 - d.y0) < 0.01) return;
    const geometry =
      tool === 'rect'
        ? {
            x: Math.min(d.x0, d.x1),
            y: Math.min(d.y0, d.y1),
            w: Math.abs(d.x1 - d.x0),
            h: Math.abs(d.y1 - d.y0),
          }
        : tool === 'circle'
          ? { x: d.x0, y: d.y0, w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) }
          : { x: d.x0, y: d.y0, w: d.x1 - d.x0, h: d.y1 - d.y0 };
    act(() =>
      addRecordingMark(session.id, {
        at: new Date(now).toISOString(),
        shape: tool,
        geometry,
        color,
        text: null,
      }),
    );
  };

  const draftMark: RecordingMark | null =
    draft && tool !== 'none'
      ? {
          id: 'draft',
          at: '',
          endAt: null,
          shape: tool,
          color,
          text: null,
          createdBy: { type: '', id: '' },
          geometry: { x: draft.x0, y: draft.y0, w: draft.x1 - draft.x0, h: draft.y1 - draft.y0 },
        }
      : null;

  // One clock with the Timeline and Overview tabs: time since the session's start.
  const sessionStart = entries.length ? Date.parse(entries[0]!.at) : session.startedAt;
  const atClock = (at: number | string) => sessionClock(at, sessionStart);
  /** The part showing `at`, when it is not the one on screen (the part switch says that one). */
  const otherPart = (at: string): string | null => {
    if (!view || view.parts.length < 2) return null;
    const target = partAt(view.parts, at);
    return target && target.index !== part ? `part ${target.index + 1}` : null;
  };
  const toggleAnnotate = () => {
    setDraft(null);
    setTool(tool === 'none' ? 'rect' : 'none');
  };
  const annotating = tool !== 'none';

  if (failure) {
    return (
      <>
        {sectionHead('Recording')}
        <FieldError>{failure}</FieldError>
      </>
    );
  }
  if (!view) {
    return (
      <>
        {sectionHead('Recording')}
        <Skeleton height={240} />
      </>
    );
  }
  if (sideBySide && view.groupId) {
    return (
      <>
        {sectionHead(
          'Recording',
          `Side by side with the group${view.role ? `, this phone is ${view.role}` : ''}`,
          <Btn variant="secondary" size="sm" onClick={() => setSideBySide(false)}>
            This phone only
          </Btn>,
        )}
        <div className={`${CARD} p-4`}>
          <SideBySide groupId={view.groupId} />
        </div>
      </>
    );
  }
  const groupButton = view.groupId ? (
    <Btn variant="secondary" size="sm" onClick={() => setSideBySide(true)}>
      Side by side with the group{view.role ? ` (this is ${view.role})` : ''}
    </Btn>
  ) : null;
  if (view.parts.length === 0) {
    return (
      <>
        {sectionHead('Recording', undefined, groupButton)}
        <div className={`${CARD} px-4 py-3`}>
          <p className="m-0 text-sm leading-5 text-text-secondary">
            {session.status === 'running'
              ? 'The recording is stored when the session ends.'
              : 'No recording is stored for this session. It is uploaded shortly after the session ends and may since have been deleted by data retention; a session with nothing on screen leaves none.'}
          </p>
        </div>
      </>
    );
  }

  const parts = view.parts.length;
  const bytes = view.parts.reduce((sum, p) => sum + p.sizeBytes, 0);
  const meta = `${parts} ${parts === 1 ? 'part' : 'parts'}, ${formatSize(bytes)}`;
  const known = duration > 0 && Number.isFinite(duration);
  const failurePct = failedEntry ? onScrubber(failedEntry.at) : null;
  const ticks = moments
    .filter((m) => m.kind !== 'failed')
    .map((m) => ({ key: m.key, pct: onScrubber(m.at) }))
    .filter((t): t is { key: string; pct: number } => t.pct !== null);
  // The card is as wide as the picture shown at its tallest plus its dark margin (p-2), and wide
  // enough for the controls; the caption under it wraps to the same width.
  const columnWidth = full
    ? undefined
    : aspect
      ? `max(320px, min(640px, calc(${MAX_PICTURE_H} * ${aspect.toFixed(4)} + 16px)))`
      : '320px';

  return (
    <div onKeyDown={onKey}>
      {sectionHead(
        'Recording',
        meta,
        file && (
          <>
            <Btn
              variant="secondary"
              size="sm"
              icon={<IconDownload size={16} />}
              title={parts > 1 ? `Download part ${part + 1}` : undefined}
              onClick={() =>
                artifactDownloadUrl(file.artifactId)
                  .then((url) => {
                    window.location.href = url;
                  })
                  .catch((err) => setError(err?.message ?? 'Download failed'))
              }
            >
              Download
            </Btn>
            {/* Used less often than a plain download: kept a click away, under "More actions". */}
            <Menu
              label="More actions"
              icon={<IconMore size={16} />}
              items={[
                {
                  label: busy ? 'Working…' : 'Burn marks into a copy',
                  disabled: busy,
                  onSelect: () => act(() => downloadBurnedRecording(session.id, part + 1)),
                },
                {
                  label: 'Proof bundle',
                  disabled: busy,
                  onSelect: () => act(() => downloadProofBundle({ sessionId: session.id })),
                },
              ]}
            />
          </>
        ),
      )}

      {(parts > 1 || groupButton) && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {parts > 1 && (
            // Many parts (a phone turned often) scroll here rather than widen the page.
            <div className="max-w-full overflow-x-auto">
              <Segmented
                label="Parts"
                value={String(part)}
                options={view.parts.map((_, i) => [String(i), `Part ${i + 1}`] as const)}
                onChange={(k) => setPart(Number(k))}
              />
            </div>
          )}
          {groupButton}
        </div>
      )}

      <div
        className={`grid gap-6 ${
          full ? 'lg:grid-cols-[minmax(0,1fr)_280px]' : 'lg:grid-cols-[auto_minmax(280px,1fr)]'
        }`}
      >
        <div
          className="flex min-w-0 flex-col gap-2"
          style={{ width: columnWidth, maxWidth: '100%' }}
        >
          <div
            ref={stage}
            className={`${CARD} flex min-w-0 flex-col overflow-hidden ${
              full ? 'h-full w-full !rounded-none' : 'w-full'
            }`}
          >
            {/* Only a thin dark margin around the picture, so the list sits beside the phone. */}
            <div
              className={`flex justify-center p-2 ${full ? 'min-h-0 flex-1 items-center' : ''}`}
              style={{ background: 'var(--rail)' }}
            >
              {src ? (
                <div className="relative max-w-full">
                  <video
                    ref={video}
                    key={file?.artifactId}
                    src={src}
                    playsInline
                    preload="metadata"
                    tabIndex={0}
                    aria-label={`Recording of ${session.name ?? session.id}`}
                    onClick={() => tool === 'none' && togglePlay()}
                    onLoadedMetadata={(e) => {
                      const v = e.currentTarget;
                      v.playbackRate = rate;
                      setDuration(v.duration);
                      if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight);
                      if (resumeAt.current > 0) v.currentTime = resumeAt.current;
                      if (resumePlaying.current) void v.play().catch(() => undefined);
                      resumePlaying.current = false;
                      setLayout((n) => n + 1);
                    }}
                    onDurationChange={(e) => setDuration(e.currentTarget.duration)}
                    onPlay={() => setPlaying(true)}
                    onPause={() => setPlaying(false)}
                    onEnded={() => setPlaying(false)}
                    onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime)}
                    onSeeked={(e) => setPosition(e.currentTarget.currentTime)}
                    onError={onVideoError}
                    style={{
                      display: 'block',
                      maxWidth: '100%',
                      maxHeight: full ? 'calc(100vh - 160px)' : MAX_PICTURE_H,
                      cursor: tool === 'none' ? 'pointer' : 'default',
                    }}
                  />
                  {box && (
                    <svg
                      role="img"
                      aria-label={`${showing.length} marks on the picture`}
                      width={box.width}
                      height={box.height}
                      onPointerDown={onDown}
                      onPointerMove={onMove}
                      onPointerUp={onUp}
                      style={{
                        position: 'absolute',
                        left: box.left,
                        top: box.top,
                        cursor: tool === 'none' ? 'default' : 'crosshair',
                        pointerEvents: tool === 'none' ? 'none' : 'auto',
                        touchAction: 'none',
                      }}
                    >
                      {showing.map((m) => (
                        <Shape key={m.id} mark={m} w={box.width} h={box.height} />
                      ))}
                      {draftMark && <Shape mark={draftMark} w={box.width} h={box.height} />}
                    </svg>
                  )}
                </div>
              ) : (
                <div className="h-[240px] w-full max-w-[320px]" aria-busy="true" />
              )}
            </div>

            <div className="flex items-center gap-3 px-3 py-2 sm:px-4">
              <Btn
                variant="ghost"
                size="sm"
                icon={playing ? <IconPause size={16} /> : <IconPlay size={16} />}
                title={playing ? 'Pause' : 'Play'}
                disabled={!src}
                onClick={togglePlay}
                className="!px-1.5"
              />
              <span className="shrink-0 whitespace-nowrap text-[13px] leading-5 text-ink tabnum">
                {clock(position * 1000)}
                {known && <span className="text-text-muted"> / {clock(duration * 1000)}</span>}
              </span>
              <div className="relative h-7 min-w-0 flex-1">
                <input
                  type="range"
                  min={0}
                  max={known ? duration : 0}
                  step={0.1}
                  value={Math.min(position, known ? duration : 0)}
                  disabled={!known}
                  aria-label="Seek"
                  aria-valuetext={`${clock(position * 1000)}${known ? ` of ${clock(duration * 1000)}` : ''}`}
                  onChange={(e) => {
                    const t = Number(e.target.value);
                    if (video.current) video.current.currentTime = t;
                    setPosition(t);
                  }}
                  className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
                />
                <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-line-strong peer-focus-visible:[outline:2px_solid_var(--focus)] peer-focus-visible:[outline-offset:6px]">
                  <div
                    className="h-full rounded-full bg-ink"
                    style={{ width: `${known ? Math.min(100, (position / duration) * 100) : 0}%` }}
                  />
                </div>
                {ticks.map((t) => (
                  <span
                    key={t.key}
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 h-2.5 w-px -translate-y-1/2 bg-text-muted"
                    style={{ left: `${t.pct}%` }}
                  />
                ))}
                {failurePct !== null && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 h-4 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full"
                    style={{ left: `${failurePct}%`, background: 'var(--state-error)' }}
                  />
                )}
                {known && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-raised bg-ink"
                    style={{ left: `${Math.min(100, (position / duration) * 100)}%` }}
                  />
                )}
              </div>
              <select
                aria-label="Playback speed"
                value={rate}
                onChange={(e) => {
                  const r = Number(e.target.value);
                  setRate(r);
                  if (video.current) video.current.playbackRate = r;
                }}
                className="hidden h-7 shrink-0 rounded-control border border-line-control bg-raised px-1.5 text-[13px] text-ink tabnum sm:block"
              >
                {SPEEDS.map((s) => (
                  <option key={s} value={s}>
                    {s}×
                  </option>
                ))}
              </select>
              <Btn
                variant="ghost"
                size="sm"
                aria-pressed={annotating}
                active={annotating}
                disabled={!src}
                title="Draw marks on the recording"
                onClick={toggleAnnotate}
                className="shrink-0"
              >
                Annotate
              </Btn>
              {canFull && (
                <Btn
                  variant="ghost"
                  size="sm"
                  icon={full ? <IconMinimize size={16} /> : <IconMaximize size={16} />}
                  title={full ? 'Leave full screen' : 'Full screen'}
                  onClick={toggleFull}
                  className="!px-1.5"
                />
              )}
            </div>

            {annotating && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2 sm:px-4">
                <Segmented
                  label="Draw on the recording"
                  value={tool as DrawTool}
                  options={TOOLS.map((t) => [t.tool, t.label] as const)}
                  onChange={setTool}
                />
                <label className="flex items-center gap-1.5 text-[13px] text-text-secondary">
                  Colour
                  <input
                    type="color"
                    value={color}
                    onChange={(e) => setColor(e.target.value)}
                    aria-label="Mark colour"
                    className="h-7 w-8 cursor-pointer rounded-control border border-line-control bg-raised p-0.5"
                  />
                </label>
                <Btn
                  variant="secondary"
                  size="sm"
                  disabled={busy || showing.length === 0}
                  onClick={() =>
                    act(() => clearRecordingMarks(session.id, new Date(now).toISOString()))
                  }
                >
                  Clear marks here
                </Btn>
                {view.marks.length > 0 && (
                  <span className="text-xs leading-4 text-text-muted tabnum">
                    {showing.length} showing · {view.marks.length} in all
                  </span>
                )}
              </div>
            )}
          </div>

          {annotating && (
            <p className="m-0 text-xs leading-4 text-text-muted tabnum">
              Drag on the picture to draw at {atClock(now)}. Turn Annotate off to play by clicking
              the picture.
            </p>
          )}
          {error && <FieldError>{error}</FieldError>}
          {file && (
            <p className="m-0 text-xs leading-4 text-text-muted tabnum">
              <span title={file.name ?? undefined}>{formatSize(file.sizeBytes)}</span>
              {file.approximate && ' · start time approximate (older Node)'}
              {parts > 1 && ' · a new part starts when recording restarts or the device rotates'}
            </p>
          )}
        </div>

        <section aria-label="Marks and bookmarks" className="min-w-0">
          <h4
            className="m-0 text-sm leading-5 font-semibold text-ink"
            title={`With the player focused: Space plays or pauses, the arrow keys move 5 seconds, B adds a bookmark${canFull ? ', F is full screen' : ''}.`}
          >
            Marks and bookmarks
          </h4>
          {moments.length === 0 ? (
            <p className={`${CARD} m-0 mt-2 px-3 py-2.5 text-[13px] leading-5 text-text-secondary`}>
              None yet. Tests add bookmarks with <span className="mono">xenon: bookmark</span>.
            </p>
          ) : (
            <ul
              className={`${CARD} m-0 mt-2 list-none max-h-[480px] divide-y divide-line overflow-y-auto p-0`}
            >
              {moments.map((m) => {
                const pct = onScrubber(m.at);
                const here =
                  pct !== null && known && Math.abs((pct / 100) * duration - position) < 1;
                const removable = m.kind === 'bookmark' || m.kind === 'mark';
                return (
                  <li key={m.key} className={`flex items-start ${here ? 'bg-canvas' : ''}`}>
                    <button
                      type="button"
                      onClick={() => {
                        video.current?.pause();
                        seek(m.at);
                      }}
                      className="flex min-w-0 flex-1 items-start gap-3 bg-transparent py-2.5 pr-2 pl-3 text-left text-[13px] leading-5 transition-colors duration-150 ease-out hover:bg-canvas"
                    >
                      <span className="shrink-0 text-text-muted tabnum" title={wallTime(m.at)}>
                        {atClock(m.at)}
                        {otherPart(m.at) && <span className="text-xs"> {otherPart(m.at)}</span>}
                      </span>
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {m.kind === 'failed' && (
                          <span className="inline-flex flex-wrap items-center gap-x-1.5 text-ink">
                            <StatusDot color="var(--state-error)" />
                            Failed: {m.entry.name}
                            {m.entry.detail && <span className="mono">{m.entry.detail}</span>}
                          </span>
                        )}
                        {m.kind === 'step' && (
                          <span className="text-ink">
                            Step: {m.entry.name}
                            {m.entry.detail ? ` ${m.entry.detail}` : ''}
                          </span>
                        )}
                        {m.kind === 'bookmark' && (
                          <>
                            <span className="text-ink">{m.bookmark.label}</span>
                            {m.bookmark.note && (
                              <span className="block text-text-secondary">{m.bookmark.note}</span>
                            )}
                            {m.bookmark.source === 'test' && (
                              <span className="block text-xs leading-4 text-text-muted">
                                Bookmark from the test
                              </span>
                            )}
                          </>
                        )}
                        {m.kind === 'mark' && (
                          <span className="inline-flex items-center gap-1.5 text-ink">
                            <StatusDot color={m.mark.color} />
                            {MARK_WORDS[m.mark.shape]} mark
                            {m.mark.shape === 'text' && m.mark.text ? `: ${m.mark.text}` : ''}
                          </span>
                        )}
                      </span>
                    </button>
                    {removable && (
                      <Btn
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        className="my-1.5 mr-1.5 shrink-0"
                        ariaLabel={`Remove ${m.kind === 'bookmark' ? `bookmark ${m.bookmark.label}` : 'mark'} at ${atClock(m.at)}`}
                        onClick={() =>
                          act(() =>
                            m.kind === 'bookmark'
                              ? removeRecordingItem(session.id, 'bookmarks', m.bookmark.id)
                              : removeRecordingItem(session.id, 'marks', m.mark.id),
                          )
                        }
                      >
                        Remove
                      </Btn>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!label.trim()) return;
              const text = label;
              act(() =>
                addRecordingBookmark(session.id, {
                  at: new Date(now).toISOString(),
                  label: text,
                }).then(() => setLabel('')),
              );
            }}
            className="mt-2 flex gap-2"
          >
            <input
              ref={bookmarkInput}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              maxLength={120}
              placeholder={`Bookmark at ${atClock(now)}`}
              aria-label="Bookmark label"
              className="h-7 min-w-0 flex-1 rounded-control border border-line-control bg-raised px-2.5 text-[13px] text-ink tabnum"
            />
            <Btn variant="secondary" size="sm" type="submit" disabled={busy || !label.trim()}>
              Add
            </Btn>
          </form>
          <p className="m-0 mt-3 text-xs leading-4 text-text-muted">
            Choose a row to go there. Steps come from the test&rsquo;s step commands.
          </p>
        </section>
      </div>
    </div>
  );
}
