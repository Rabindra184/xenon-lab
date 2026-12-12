// A session's captured network traffic (docs/adr/0034), from the plugin dashboard's network panel:
// the requests the app made through `xenon:networkCapture`, filterable, with headers, bodies and
// timings on demand. While the session runs, the panel follows the capture live on the session's
// Node (DBG-009: `/v1/sessions/:id/network/requests`, polled); once it has ended, the HAR the Node
// uploaded is read through the Hub (`/v1/artifacts/:id/har`). Only a member with
// `devices:control` sees the section, as only they may read a capture.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  Btn,
  EmptyState,
  FieldError,
  IconDownload,
  Input,
  IconSearch,
  Status,
  Toggle,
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
import { toast } from '../toast';
import type { SessionArtifact } from '../types';
import {
  TIMING_PHASES,
  harFailed,
  harMatches,
  harRow,
  harRows,
  mergeHarRows,
  visibleRows,
} from '../har';
import type { HarRow, HarTimings } from '../har';
import { formatSize, sectionHead } from './SessionEvidence';
import { useMe } from '../LoginGate';

/** Rows drawn at once; a filter narrows a longer capture. */
const MAX_ROWS = 500;
/** A body longer than this is cut when shown (it is whole in the downloaded file). */
const MAX_BODY_CHARS = 20_000;

const statusTone = (r: HarRow): StateTone =>
  // A working pass-through tunnel is grey (content not seen), a refusal a warning.
  r.passthrough && !r.failure
    ? 'off'
    : r.failure === 'not_decrypted'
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

export function NetworkPanel({ sessionId, running }: { sessionId: string; running: boolean }) {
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
    () => (current ?? []).filter((r) => (!onlyFailed || harFailed(r)) && harMatches(r, q)),
    [current, onlyFailed, q],
  );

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
        {sectionHead('Network traffic')}
        <EmptyState
          compact
          title={running ? 'No traffic captured yet' : 'No traffic captured'}
          note={
            <>
              Only a session started with <span className="mono">xenon:networkCapture</span> records
              its requests. To read HTTPS from a debug build, have it trust the capture CA.
            </>
          }
          action={caButton}
        />
      </section>
    );
  }
  const failedCount = (current ?? []).filter(harFailed).length;

  return (
    <section aria-label="Network traffic">
      {sectionHead(
        'Network traffic',
        current
          ? `${current.length} ${current.length === 1 ? 'request' : 'requests'} · ${failedCount} failed`
          : capture
            ? `${formatSize(capture.size)} captured`
            : 'Shown when the session ends',
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {following && running && live === 'live' && (
          <Status tone="ok" size="sm">
            Live
          </Status>
        )}
        {capture && !rows && (
          <Btn variant="secondary" size="sm" onClick={() => void show()} disabled={loading}>
            {loading ? 'Reading…' : following ? 'Show the full capture' : 'Show requests'}
          </Btn>
        )}
        {current && (
          <>
            <Input
              placeholder="Filter by method, URL, status or type"
              icon={<IconSearch size={14} />}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ flex: '1 1 240px', maxWidth: 360 }}
            />
            <Toggle checked={onlyFailed} onChange={setOnlyFailed} label="Failed only" />
          </>
        )}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 4 }}>
          {caButton}
          {capture && (
            <Btn variant="secondary" size="sm" icon={<IconDownload size={14} />} onClick={download}>
              Download HAR
            </Btn>
          )}
        </span>
      </div>
      {live === 'unsupported' && !rows && (
        <p style={{ color: 'var(--text-muted)', margin: '8px 0 0' }}>
          This device&apos;s Node cannot show traffic while the session runs. The capture appears
          here when the session ends.
        </p>
      )}
      {following && dropped > 0 && (
        <p style={{ color: 'var(--text-muted)', margin: '8px 0 0', fontSize: 12 }}>
          {dropped} {dropped === 1 ? 'request was' : 'requests were'} dropped from the Node&apos;s
          buffer before they could be shown.
        </p>
      )}
      {error && (
        <div style={{ marginTop: 8 }}>
          <FieldError>{error}</FieldError>
        </div>
      )}
      {current && current.length === 0 && (
        <p style={{ color: 'var(--text-muted)', margin: '8px 0 0' }}>
          {rows ? 'The capture holds no requests.' : 'No requests yet.'}
        </p>
      )}
      {current && current.length > 0 && (
        <div
          style={{
            marginTop: 8,
            overflowX: 'auto',
            border: '1px solid var(--line)',
            borderRadius: 6,
          }}
        >
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Method</th>
                <th scope="col">URL</th>
                <th scope="col">Type</th>
                <th scope="col" className="num">
                  Size
                </th>
                <th scope="col" className="num">
                  Time
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleRows(shown, MAX_ROWS, rows === null).map((r) => {
                const key = rowKey(r);
                const detail = r.id && rows === null ? details[r.id] : undefined;
                return (
                  <Fragment key={key}>
                    <tr onClick={() => toggle(r)} style={{ cursor: 'pointer' }}>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          aria-expanded={open === key}
                          aria-label={`${open === key ? 'Hide' : 'Show'} details of ${r.method} ${r.url}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggle(r);
                          }}
                        >
                          <Status tone={statusTone(r)} size="sm">
                            {r.passthrough && !r.failure
                              ? r.open
                                ? 'Open tunnel'
                                : 'Passed through'
                              : r.failure === 'not_decrypted'
                                ? 'Not decrypted'
                                : r.status === 0
                                  ? 'No response'
                                  : r.status}
                          </Status>
                        </button>
                      </td>
                      <td className="mono">{r.method}</td>
                      <td className="mono" style={{ maxWidth: 520, wordBreak: 'break-all' }}>
                        <span style={{ color: 'var(--text-muted)' }}>{r.host}</span>
                        <span className="primary">{r.path}</span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.mimeType || '—'}</td>
                      <td className="num">{r.size === null ? '—' : formatSize(r.size)}</td>
                      <td className="num">
                        {r.timeMs === null || r.open ? '—' : `${Math.round(r.timeMs)} ms`}
                      </td>
                    </tr>
                    {open === key && (
                      <tr>
                        <td colSpan={6} style={{ background: 'var(--surface-inset)' }}>
                          <ExchangeDetail
                            r={detail && detail !== 'gone' ? detail : r}
                            note={
                              detail === null
                                ? 'Reading the bodies…'
                                : detail === 'gone'
                                  ? 'The Node no longer holds this request; its bodies are in the capture when the session ends.'
                                  : detail?.bodiesOmitted
                                    ? 'The bodies are too large to show live; they are in the capture when the session ends.'
                                    : null
                            }
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {shown.length > MAX_ROWS && (
            <p style={{ color: 'var(--text-muted)', margin: 8, fontSize: 12 }}>
              Showing the {rows === null ? 'newest' : 'first'} {MAX_ROWS} of {shown.length}. Filter
              to narrow them down.
            </p>
          )}
          {shown.length === 0 && (
            <p style={{ color: 'var(--text-muted)', margin: 8 }}>No request matches the filter.</p>
          )}
        </div>
      )}
    </section>
  );
}

/** Headers, bodies and timings of one exchange. The Node redacted credentials when it captured them. */
function ExchangeDetail({ r, note }: { r: HarRow; note: string | null }) {
  const block = (title: string, body: string | null) =>
    body ? (
      <div>
        <div style={{ fontWeight: 500, margin: '8px 0 4px' }}>{title}</div>
        <pre
          className="mono"
          style={{
            margin: 0,
            fontSize: 12,
            lineHeight: '18px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            maxHeight: 240,
            overflow: 'auto',
          }}
        >
          {body.length > MAX_BODY_CHARS
            ? `${body.slice(0, MAX_BODY_CHARS)}\n… cut at ${MAX_BODY_CHARS.toLocaleString()} characters`
            : body}
        </pre>
      </div>
    ) : null;
  const headerList = (h: { name: string; value: string }[]) =>
    h.length ? h.map((x) => `${x.name}: ${x.value}`).join('\n') : null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 14 }}>
      <div className="mono" style={{ wordBreak: 'break-all' }}>
        {r.method} {r.url}
      </div>
      {r.comment && <div style={{ color: 'var(--text-muted)' }}>{r.comment}</div>}
      {note && <div style={{ color: 'var(--text-muted)' }}>{note}</div>}
      {r.timings && !r.open && <TimingBreakdown t={r.timings} />}
      {block('Request headers', headerList(r.requestHeaders))}
      {block('Request body', r.requestBody)}
      {block(
        `Response headers${r.statusText ? ` (${r.status} ${r.statusText})` : ''}`,
        headerList(r.responseHeaders),
      )}
      {block('Response body', r.responseBody)}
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
      <div style={{ fontWeight: 500, margin: '8px 0 4px' }}>Timing</div>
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
