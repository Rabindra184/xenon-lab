// A session's captured network traffic (docs/adr/0034), from the plugin dashboard's network panel:
// the requests the app made through `xenon:networkCapture`, filterable, with headers, bodies and
// timings on demand. While the session runs, the panel follows the capture live on the session's
// Node (DBG-009: `/v1/sessions/:id/network/requests`, polled); once it has ended, the HAR the Node
// uploaded is read through the Hub (`/v1/artifacts/:id/har`). Only a member with
// `devices:control` sees the section, as only they may read a capture.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  EmptyState,
  FieldError,
  IconCopy,
  IconDownload,
  IconSearch,
  IconX,
  Input,
  Status,
} from '../primitives';
import type { StateTone } from '../primitives';
import {
  artifactDownloadUrl,
  fetchHar,
  fetchLiveNetwork,
  fetchLiveNetworkEntry,
  fetchSessionArtifacts,
  downloadCaptureCa,
} from '../api';
import { copyWithToast, toast } from '../toast';
import type { SessionArtifact } from '../types';
import {
  TIMING_PHASES,
  harFailed,
  harNotDecrypted,
  harRequestFailed,
  harMatches,
  harRow,
  harRows,
  mergeHarRows,
  visibleRows,
} from '../har';
import type { HarHeader, HarRow, HarTimings } from '../har';
import { CARD, formatSize, sectionHead } from './SessionEvidence';
import { useMe } from '../LoginGate';
import { captureHint } from '../captureHint';

/** Rows drawn at once; a filter narrows a longer capture. */
const MAX_ROWS = 500;
/** A body longer than this is cut when shown (it is whole in the downloaded file). */
const MAX_BODY_CHARS = 20_000;

/** A failed exchange's tone is never ok or grey: its dot, word and row edge agree. */
const statusTone = (r: HarRow): StateTone => {
  const tone = codeTone(r);
  return harFailed(r) && (tone === 'ok' || tone === 'off') ? 'error' : tone;
};

const codeTone = (r: HarRow): StateTone =>
  // A working pass-through tunnel is grey (content not seen), a refusal a warning.
  r.passthrough && !r.failure
    ? 'off'
    : r.failure === 'not_decrypted' || r.failure === 'not_tls'
      ? 'warn'
      : r.status === 0 || r.status >= 500
        ? 'error'
        : r.status >= 400
          ? 'warn'
          : r.status >= 300
            ? 'off'
            : 'ok';

/** How often a running session's captures are looked for: the Node uploads one at the end. */
const POLL_MS = 5_000;
/** How often the live view asks the Node for what changed. */
const LIVE_POLL_MS = 2_000;
/** A session the page calls running before its capture answers: retried for a minute. */
const EARLY_RETRY_MS = 5_000;
const EARLY_RETRIES = 12;
/** Looks for the uploaded capture after a followed session ended: two minutes. */
const AFTER_END_LOOKS = 24;
/** The longest wait between live reads while the Hub or the Node keeps failing. */
const MAX_BACKOFF_MS = 30_000;

/**
 * The live view's state: `waiting` until the first answer; `live` while it follows the capture;
 * `unsupported` when the device's Node predates the live view; `off` when the session captures
 * nothing, has ended, or may not be read.
 */
type LiveState = 'waiting' | 'live' | 'unsupported' | 'off';

const rowKey = (r: HarRow) => r.id ?? `#${r.index}`;

export function NetworkPanel({
  sessionId,
  running,
  udid,
  captureCa,
}: {
  sessionId: string;
  running: boolean;
  /** The session's device, named in the setup command a phone that is not set up needs. */
  udid: string;
  /** How the device trusted the capture CA (`captureHint`); null for an older session. */
  captureCa: string | null;
}) {
  const { can } = useMe();
  const allowed = can('devices:control');
  const [captures, setCaptures] = useState<SessionArtifact[] | null>(null);
  const [rows, setRows] = useState<HarRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [live, setLive] = useState<LiveState>('waiting');
  const [liveRows, setLiveRows] = useState<HarRow[]>([]);
  const [dropped, setDropped] = useState(0);
  // An opened live row read again with its bodies, by id; null while it is being read.
  const [details, setDetails] = useState<Record<string, HarRow | 'gone' | null>>({});
  const cursor = useRef(0);
  // Read by the artifact poll without re-running it.
  const followedRef = useRef(false);
  const capturedRef = useRef(false);
  followedRef.current = liveRows.length > 0;
  capturedRef.current = (captures?.length ?? 0) > 0;

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    const load = () =>
      fetchSessionArtifacts(sessionId, 'network_capture')
        .then((items) => live && setCaptures(items))
        .catch(() => live && setCaptures((c) => c ?? []));
    void load();
    // A running session's capture arrives as it ends. After it ended, a session that was followed
    // live keeps looking a while: the Node uploads and the Hub verifies the HAR after the end.
    let after = 0;
    const timer = running
      ? setInterval(load, POLL_MS)
      : followedRef.current
        ? setInterval(() => {
            if (++after > AFTER_END_LOOKS || capturedRef.current) return;
            void load();
          }, POLL_MS)
        : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [sessionId, allowed, running]);

  // Another session: start the live view over.
  useEffect(() => {
    cursor.current = 0;
    setLive('waiting');
    setLiveRows([]);
    setDropped(0);
    setDetails({});
    setRows(null);
    setOpen(null);
  }, [sessionId]);

  // The live view: one read at a time, the next 2 s after the last answered (at once while the
  // Node has more). Rows the session already showed stay until the artifact replaces them.
  useEffect(() => {
    if (!allowed || !running) {
      setLive((s) => (s === 'live' || s === 'waiting' ? 'off' : s));
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // The page may call the session running before its capture (or lease) is in place: those
    // refusals are retried a while before the view gives up.
    let early = 0;
    let backoff = LIVE_POLL_MS;
    const poll = async () => {
      try {
        const page = await fetchLiveNetwork(sessionId, cursor.current);
        if (stopped) return;
        cursor.current = page.seq;
        setDropped((d) => d + page.dropped);
        if (page.entries.length) {
          setLiveRows((r) => mergeHarRows(r, page.entries));
          // A changed exchange's bodies are read again when it is next opened.
          const changed = page.entries.map((e: any) => (typeof e?._id === 'string' ? e._id : ''));
          setDetails((d) => {
            if (!changed.some((id) => id in d)) return d;
            const next = { ...d };
            for (const id of changed) delete next[id];
            return next;
          });
        }
        setLive('live');
        backoff = LIVE_POLL_MS;
        timer = setTimeout(() => void poll(), page.more ? 0 : LIVE_POLL_MS);
      } catch (err: any) {
        if (stopped) return;
        const code = err?.message;
        if (code === 'live_unsupported') return setLive('unsupported');
        const notYet = code === 'not_capturing' || code === 'lease_not_held';
        if (notYet && cursor.current === 0 && early++ < EARLY_RETRIES) {
          timer = setTimeout(() => void poll(), EARLY_RETRY_MS);
          return;
        }
        // Not capturing, ended, signed out, or not ours to read; or a Hub without the live view,
        // or a Node that cannot read its capture: nothing more to follow, the artifact will do.
        if ([401, 403, 404, 409].includes(err?.status)) return setLive('off');
        if (code === 'network_live_unavailable' || code === 'capture_failed') {
          return setLive('off');
        }
        // The Node or the network hiccuped: try again, waiting longer each time it repeats.
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        timer = setTimeout(() => void poll(), backoff);
      }
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, allowed, running]);

  const capture = captures?.[captures.length - 1] ?? null;
  const show = async () => {
    if (!capture) return;
    setLoading(true);
    setError(null);
    try {
      setRows(harRows(await fetchHar(capture.id)));
      setOpen(null);
    } catch (err: any) {
      setError(
        err?.status === 413
          ? 'This capture is too large to show here. Download it and open it in a HAR viewer.'
          : `Could not read the capture: ${err?.message ?? 'the request failed'}`,
      );
    } finally {
      setLoading(false);
    }
  };
  const download = () =>
    capture &&
    artifactDownloadUrl(capture.id)
      .then((url) => {
        window.location.href = url;
      })
      .catch((err) => setError(err?.message ?? 'Download failed'));

  // A session followed live switches to its uploaded capture once it has ended: the HAR has the
  // bodies and everything the Node's buffer had to drop.
  const followed = liveRows.length > 0;
  useEffect(() => {
    if (followed && capture && !running && rows === null && !loading && !error) void show();
  }, [followed, capture?.id, running]);

  // The artifact once it is read; until then, what the live view followed.
  const following = rows === null && liveRows.length > 0;
  const current = rows ?? (liveRows.length > 0 || live === 'live' ? liveRows : null);
  const toggle = (r: HarRow) => {
    const key = rowKey(r);
    if (open === key) return setOpen(null);
    setOpen(key);
    // A live row has no bodies: read them from the Node while the session still runs.
    if (rows === null && r.id && running && details[r.id] === undefined) {
      const id = r.id;
      setDetails((d) => ({ ...d, [id]: null }));
      // An answer that comes after the row changed (its read was cleared) is dropped.
      const settle = (value: HarRow | 'gone' | undefined) =>
        setDetails((d) => {
          if (d[id] !== null) return d;
          const next = { ...d };
          if (value === undefined) delete next[id];
          else next[id] = value;
          return next;
        });
      fetchLiveNetworkEntry(sessionId, id)
        .then((entry) => settle(harRow(entry, r.index)))
        // Gone only when the Node says so; any other failure may be tried again by reopening.
        .catch((err: any) => settle(err?.message === 'unknown_request' ? 'gone' : undefined));
    }
  };

  const shown = useMemo(
    () => (current ?? []).filter((r) => (!onlyFailed || harRequestFailed(r)) && harMatches(r, q)),
    [current, onlyFailed, q],
  );
  const drawn = useMemo(() => visibleRows(shown, MAX_ROWS, rows === null), [shown, rows]);
  // The drawn rows' span on the capture's clock, for the timing bars (a waterfall).
  const span = useMemo(() => {
    let from = Infinity;
    let to = -Infinity;
    for (const r of drawn) {
      const at = r.startedAt ? Date.parse(r.startedAt) : NaN;
      if (!Number.isFinite(at) || r.timeMs === null || r.open) continue;
      from = Math.min(from, at);
      to = Math.max(to, at + r.timeMs);
    }
    return from < to ? { from, ms: to - from } : null;
  }, [drawn]);

  // Nothing to say when the session captured nothing, or the viewer may not read captures.
  if (!allowed) return null;
  const caButton = (
    <Btn
      variant="secondary"
      size="sm"
      icon={<IconDownload size={14} />}
      title="The Nodes' capture CA, to trust in a debug build's network_security_config"
      onClick={() =>
        void downloadCaptureCa().catch((e) =>
          toast(`Could not download the CA certificate: ${(e as Error).message}`, 'error'),
        )
      }
    >
      CA certificate
    </Btn>
  );
  // Nothing captured: say so, and offer the CA a debug build trusts before capturing.
  if (!capture && live !== 'unsupported' && current === null) {
    return (
      <section aria-label="Network traffic">
        {sectionHead('Network')}
        <div className={CARD}>
          <EmptyState
            compact
            title={running ? 'No traffic captured yet' : 'No traffic captured'}
            note={
              <>
                Only a session started with <span className="mono">xenon:networkCapture</span>{' '}
                records its requests. To read HTTPS from a debug build, have it trust the capture
                CA.
              </>
            }
            action={caButton}
          />
        </div>
      </section>
    );
  }
  const failedCount = (current ?? []).filter(harRequestFailed).length;
  const undecrypted = (current ?? []).filter(harNotDecrypted).length;
  const hint = captureHint(captureCa, udid);
  // Response bodies only: request bodies and headers are not counted, and some rows say no size.
  const sized = (current ?? []).filter((r) => r.size !== null);
  const bodyBytes = sized.reduce((n, r) => n + (r.size ?? 0), 0);
  const downloadButton = capture && (
    <Btn variant="secondary" size="sm" icon={<IconDownload size={14} />} onClick={download}>
      Download HAR
    </Btn>
  );
  const showButton = capture && !rows && (
    <Btn variant="secondary" size="sm" onClick={() => void show()} disabled={loading}>
      {loading ? 'Reading…' : following ? 'Show the full capture' : 'Show requests'}
    </Btn>
  );
  // The selected row is looked up each render (a live row is replaced in place as it changes),
  // among the rows drawn: a request the filter hides shows no detail, beside the table or below.
  const selected = open === null ? null : (drawn.find((r) => rowKey(r) === open) ?? null);
  const detailOf = (r: HarRow) => {
    const detail = r.id && rows === null ? details[r.id] : undefined;
    return {
      r: detail && detail !== 'gone' ? detail : r,
      note:
        detail === null
          ? 'Reading the bodies…'
          : detail === 'gone'
            ? 'The Node no longer holds this request; its bodies are in the capture when the session ends.'
            : detail?.bodiesOmitted
              ? 'The bodies are too large to show live; they are in the capture when the session ends.'
              : null,
    };
  };
  // An open request's detail takes the type column's room, so the URLs keep theirs; the type is
  // in its headers.
  const typeCol = selected ? '!hidden' : '';
  const segment = (failedOnly: boolean, label: string) => (
    <button
      type="button"
      aria-pressed={onlyFailed === failedOnly}
      onClick={() => setOnlyFailed(failedOnly)}
      className={`h-7 px-2.5 rounded text-[13px] whitespace-nowrap transition-colors duration-150 ease-out ${
        onlyFailed === failedOnly
          ? 'bg-raised text-ink font-medium'
          : 'text-text-secondary hover:text-ink'
      }`}
      style={onlyFailed === failedOnly ? { boxShadow: '0 0 0 1px var(--line-control)' } : undefined}
    >
      {label}
    </button>
  );

  return (
    <section aria-label="Network traffic">
      {sectionHead(
        'Network',
        current
          ? [
              `${current.length} ${current.length === 1 ? 'request' : 'requests'}`,
              `${failedCount} failed`,
              undecrypted > 0 && `${undecrypted} not decrypted`,
              sized.length > 0 && `${formatSize(bodyBytes)} of response bodies`,
            ]
              .filter(Boolean)
              .join(' · ')
          : capture
            ? `${formatSize(capture.size)} captured`
            : 'Shown when the session ends',
        (following && running && live === 'live') || current ? (
          <>
            {following && running && live === 'live' && (
              <Status tone="ok" size="sm">
                Live
              </Status>
            )}
            {current && (
              <>
                <div className="w-full sm:w-72">
                  <Input
                    placeholder="Filter by method, URL, status or type"
                    icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>
                <div
                  role="group"
                  aria-label="Requests shown"
                  className="inline-flex items-center gap-0.5 p-0.5 rounded-control border border-line bg-inset"
                >
                  {segment(false, 'All')}
                  {segment(true, 'Failed')}
                </div>
              </>
            )}
          </>
        ) : undefined,
      )}
      <div className="flex flex-col gap-3">
        {live === 'unsupported' && !rows && (
          <p className="m-0 text-[13px] leading-5 text-text-muted">
            This device&apos;s Node cannot show traffic while the session runs. The capture appears
            here when the session ends.
          </p>
        )}
        {following && dropped > 0 && (
          <p className="m-0 text-xs leading-4 text-text-muted">
            {dropped} {dropped === 1 ? 'request was' : 'requests were'} dropped from the Node&apos;s
            buffer before they could be shown.
          </p>
        )}
        {error && <FieldError>{error}</FieldError>}
        {undecrypted > 0 && (
          <p className="m-0 max-w-[80ch] text-[13px] leading-5 text-text-secondary">
            {undecrypted === 1
              ? '1 connection was not decrypted: the app did not trust the lab’s certificate, so the Node passed that host through unread from then on. '
              : `${undecrypted} connections were not decrypted: the app did not trust the lab’s certificate, so the Node passed those hosts through unread from then on. `}
            {hint.lead}
            {hint.command && (
              <>
                {' '}
                <code className="font-mono text-[12px] text-text-primary">{hint.command}</code>{' '}
              </>
            )}
            {hint.rest}
          </p>
        )}
        {current === null && (
          <div className={`${CARD} flex flex-wrap items-center gap-2 px-4 py-3`}>
            <p className="m-0 mr-auto text-[13px] leading-5 text-text-secondary">
              {capture
                ? 'Read the capture to list its requests, or download the HAR.'
                : 'No capture yet.'}
            </p>
            {showButton}
            {caButton}
            {downloadButton}
          </div>
        )}
        {current && (
          // Above the table, not under it: a capture may run to hundreds of rows.
          <div className="flex flex-wrap items-center justify-end gap-2">
            {showButton}
            {caButton}
            {downloadButton}
          </div>
        )}
        {current && (
          // The panel's own width, not the window's, decides whether the detail fits beside the
          // table: the panel is narrower than the window until it is widened.
          <div className="[container-type:inline-size]">
            <div className="flex items-stretch gap-4">
              <div className={`${CARD} min-w-0 flex-1 overflow-hidden`}>
                {current.length === 0 ? (
                  <p className="m-0 px-4 py-6 text-[13px] leading-5 text-text-muted">
                    {rows ? 'The capture holds no requests.' : 'No requests yet.'}
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="ds-table">
                      <thead>
                        <tr>
                          <th scope="col">Method</th>
                          <th scope="col">URL</th>
                          <th scope="col">Status</th>
                          <th scope="col" className={`hidden sm:table-cell ${typeCol}`}>
                            Type
                          </th>
                          <th scope="col" className="num hidden sm:table-cell">
                            Size
                          </th>
                          <th scope="col" className="num hidden sm:table-cell">
                            Time
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {drawn.map((r) => {
                          const key = rowKey(r);
                          const on = open === key;
                          const tone = statusTone(r);
                          const failed = harFailed(r);
                          const edge = failed ? (tone === 'warn' ? 'warn' : 'error') : undefined;
                          const sel = on ? 'bg-inset' : '';
                          const at = r.startedAt ? Date.parse(r.startedAt) : NaN;
                          const bar =
                            span && Number.isFinite(at) && r.timeMs !== null && !r.open
                              ? {
                                  left: `${((at - span.from) / span.ms) * 100}%`,
                                  width: `max(2px, ${(r.timeMs / span.ms) * 100}%)`,
                                }
                              : null;
                          const { r: shownRow, note } = detailOf(r);
                          return (
                            <Fragment key={key}>
                              <tr
                                data-tone={edge}
                                onClick={() => toggle(r)}
                                style={{ cursor: 'pointer' }}
                              >
                                <td className={`whitespace-nowrap ${sel}`}>
                                  <button
                                    type="button"
                                    className="mono text-ink"
                                    aria-expanded={on}
                                    aria-label={`${on ? 'Hide' : 'Show'} details of ${r.method} ${r.url}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggle(r);
                                    }}
                                  >
                                    {r.method}
                                  </button>
                                </td>
                                <td className={`mono w-full max-w-0 ${sel}`}>
                                  <div className="truncate" title={r.url}>
                                    <span className="text-text-muted">{r.host}</span>
                                    <span className="text-ink">{r.path}</span>
                                  </div>
                                </td>
                                <td className={`whitespace-nowrap ${sel}`}>
                                  <Status
                                    tone={tone}
                                    size="sm"
                                    style={{
                                      fontSize: 13,
                                      lineHeight: '20px',
                                      // Ink beside the dot: the row's edge already marks it.
                                      ...(edge ? { color: 'var(--text-primary)' } : {}),
                                    }}
                                  >
                                    {statusWord(r)}
                                  </Status>
                                </td>
                                <td
                                  className={`hidden sm:table-cell whitespace-nowrap ${typeCol} ${sel}`}
                                  title={r.mimeType || undefined}
                                >
                                  {r.mimeType || '—'}
                                </td>
                                <td className={`num hidden sm:table-cell whitespace-nowrap ${sel}`}>
                                  {r.size === null ? '—' : formatSize(r.size)}
                                </td>
                                <td className={`num hidden sm:table-cell ${sel}`}>
                                  <span className="inline-flex items-center justify-end gap-2">
                                    <span
                                      aria-hidden="true"
                                      className="relative hidden h-1.5 w-20 overflow-hidden rounded-full bg-inset lg:block"
                                    >
                                      {bar && (
                                        <span
                                          className="absolute inset-y-0 rounded-full"
                                          style={{
                                            ...bar,
                                            background: edge
                                              ? `var(--state-${edge})`
                                              : 'var(--text-faint)',
                                          }}
                                        />
                                      )}
                                    </span>
                                    <span className="min-w-[3.5rem] whitespace-nowrap">
                                      {r.timeMs === null || r.open
                                        ? '—'
                                        : `${Math.round(r.timeMs)} ms`}
                                    </span>
                                  </span>
                                </td>
                              </tr>
                              {on && (
                                // Below the row while the panel is narrow; beside the table
                                // (the aside below) once it has room.
                                <tr className="[@container(min-width:900px)]:hidden">
                                  <td colSpan={6} className="!bg-raised !p-0">
                                    <ExchangeDetail
                                      r={shownRow}
                                      note={note}
                                      onClose={() => setOpen(null)}
                                    />
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                        {shown.length === 0 && (
                          <tr>
                            <td colSpan={6} className="text-text-muted">
                              No request matches the filter.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
                {(shown.length > MAX_ROWS ||
                  (shown.length > 0 && shown.length < current.length)) && (
                  <p className="m-0 border-t border-line px-4 py-2.5 text-xs leading-4 text-text-muted tabnum">
                    {shown.length > MAX_ROWS
                      ? `Showing the ${rows === null ? 'newest' : 'first'} ${MAX_ROWS} of ${shown.length}. Filter to narrow them down.`
                      : `Showing ${shown.length} of ${current.length}`}
                  </p>
                )}
              </div>
              {selected && (
                // As tall as the table beside it, scrolling on its own.
                <aside
                  aria-label="Request details"
                  className={`${CARD} relative hidden min-h-[320px] w-[320px] flex-none [@container(min-width:900px)]:block`}
                >
                  <div className="absolute inset-0 overflow-y-auto">
                    <ExchangeDetail {...detailOf(selected)} onClose={() => setOpen(null)} />
                  </div>
                </aside>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** What the status cell says: the code, or why there is none. */
const statusWord = (r: HarRow) =>
  r.passthrough && !r.failure
    ? r.open
      ? 'Open tunnel'
      : 'Passed through'
    : r.failure === 'not_decrypted'
      ? 'Not decrypted'
      : r.failure === 'not_tls'
        ? 'No TLS'
        : r.status === 0
          ? 'No response'
          : r.status;

/** The value the Node writes in place of a credential header (crates/xenon-node/src/capture.rs). */
const REDACTED = '[redacted]';

/** Headers, bodies and timings of one exchange. The Node redacted credentials when it captured them. */
function ExchangeDetail({
  r,
  note,
  onClose,
}: {
  r: HarRow;
  note: string | null;
  onClose: () => void;
}) {
  const tone = statusTone(r);
  const failed = harFailed(r);
  const edge = failed ? (tone === 'warn' ? 'warn' : 'error') : null;
  const word = statusWord(r);
  const heading = (title: string, action?: ReactNode) => (
    <div className="flex items-center justify-between gap-2">
      <h4 className="m-0 text-sm leading-5 font-semibold text-ink">{title}</h4>
      {action}
    </div>
  );
  const body = (title: string, text: string | null) =>
    text ? (
      <div>
        {heading(
          title,
          <Btn
            size="sm"
            icon={<IconCopy size={14} />}
            title={`Copy the ${title.toLowerCase()}`}
            onClick={() => void copyWithToast(text, `the ${title.toLowerCase()}`)}
          />,
        )}
        <pre
          className="mono m-0 mt-1.5 max-h-56 overflow-auto rounded-control bg-inset px-3 py-2.5 text-xs leading-[18px] text-ink"
          style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}
        >
          {text.length > MAX_BODY_CHARS
            ? `${text.slice(0, MAX_BODY_CHARS)}\n… cut at ${MAX_BODY_CHARS.toLocaleString()} characters`
            : text}
        </pre>
      </div>
    ) : null;
  const headers = (title: string, h: HarHeader[]) =>
    h.length ? (
      <div>
        {heading(title)}
        <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-[18px]">
          {h.map((x, i) => (
            <Fragment key={i}>
              <dt className="mono break-all text-text-muted">{x.name}</dt>
              {x.value === REDACTED ? (
                <dd className="m-0 text-text-muted">redacted</dd>
              ) : (
                <dd className="mono m-0 break-all text-ink">{x.value}</dd>
              )}
            </Fragment>
          ))}
        </dl>
      </div>
    ) : null;
  return (
    <div className="min-w-0">
      <div className="flex items-start gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-5">
            <span className="mono font-medium text-ink">{r.method}</span>
            <Status
              tone={tone}
              size="sm"
              style={{
                fontSize: 13,
                lineHeight: '20px',
                ...(edge ? { color: `var(--state-${edge}-text)` } : {}),
              }}
            >
              {word}
              {typeof word === 'number' && r.statusText ? ` ${r.statusText}` : ''}
            </Status>
            {r.timeMs !== null && !r.open && (
              <span className="tabnum text-text-muted">{Math.round(r.timeMs)} ms</span>
            )}
          </p>
          <p className="mono m-0 mt-1 break-all text-xs leading-[18px] text-text-secondary">
            {r.url}
          </p>
        </div>
        <Btn size="sm" icon={<IconX size={16} />} title="Close details" onClick={onClose} />
      </div>
      <div className="flex flex-col gap-4 px-4 py-4">
        {(r.comment || note) && (
          <div className="flex flex-col gap-1 text-[13px] leading-5 text-text-muted">
            {r.comment && <p className="m-0">{r.comment}</p>}
            {note && <p className="m-0">{note}</p>}
          </div>
        )}
        {r.timings && !r.open && <TimingBreakdown t={r.timings} />}
        {headers('Request headers', r.requestHeaders)}
        {body('Request body', r.requestBody)}
        {headers('Response headers', r.responseHeaders)}
        {body('Response body', r.responseBody)}
      </div>
    </div>
  );
}

const fmtMs = (ms: number) => (ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`);

/**
 * Where the exchange's time went (DBG-011): one row a phase, a bar to scale. A phase that did not
 * happen (no TLS for plain HTTP, no lookup through a tunnel) is listed as such, not as zero. TLS
 * is part of connecting, so it is drawn inside it.
 */
function TimingBreakdown({ t }: { t: HarTimings }) {
  const total =
    (t.dns ?? 0) + (t.connect ?? 0) + (t.send ?? 0) + (t.wait ?? 0) + (t.receive ?? 0) || 1;
  return (
    <div>
      <h4 className="m-0 mb-1.5 text-sm leading-5 font-semibold text-ink">Timing</h4>
      {/* A grid, not a table: it sits inside a .ds-table cell, whose row rules would apply. */}
      <dl
        aria-label="Timing"
        style={{
          display: 'grid',
          gridTemplateColumns: 'max-content max-content minmax(60px, 1fr)',
          columnGap: 8,
          rowGap: 2,
          alignItems: 'center',
          fontSize: 12,
          margin: 0,
        }}
      >
        {TIMING_PHASES.map(({ key, label }) => {
          const v = t[key];
          return (
            <Fragment key={key}>
              <dt
                style={{
                  paddingLeft: key === 'ssl' ? 12 : 0,
                  whiteSpace: 'nowrap',
                  color: 'var(--text-secondary)',
                }}
              >
                {key === 'ssl' ? `of which ${label}` : label}
              </dt>
              <dd
                style={{
                  margin: 0,
                  textAlign: 'right',
                  whiteSpace: 'nowrap',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {v === null ? <span style={{ color: 'var(--text-muted)' }}>n/a</span> : fmtMs(v)}
              </dd>
              <div aria-hidden="true">
                {v !== null && v > 0 && (
                  <div
                    style={{
                      height: 6,
                      borderRadius: 2,
                      width: `${Math.max(1, Math.min(100, (v / total) * 100))}%`,
                      background: key === 'ssl' ? 'var(--text-faint)' : 'var(--text-muted)',
                    }}
                  />
                )}
              </div>
            </Fragment>
          );
        })}
      </dl>
    </div>
  );
}
