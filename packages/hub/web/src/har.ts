/**
 * A HAR 1.2 capture (docs/adr/0034) as the rows the dashboard's network panel shows. Pure, so it
 * is tested on its own. The capture comes from the session's own phone: every field is read
 * defensively, and nothing in it is trusted to be well formed.
 */

export interface HarHeader {
  name: string;
  value: string;
}

export interface HarRow {
  /** Position in the capture, for keys and for "n of m". */
  index: number;
  startedAt: string | null;
  method: string;
  url: string;
  host: string;
  /** Path and query, as shown in the table. */
  path: string;
  /** 0 when the request got no response (a failed connection). */
  status: number;
  statusText: string;
  mimeType: string;
  /** Response body size in bytes, when the capture says. */
  size: number | null;
  /** Total time in ms, when the capture says. */
  timeMs: number | null;
  requestHeaders: HarHeader[];
  responseHeaders: HarHeader[];
  requestBody: string | null;
  responseBody: string | null;
  /** The capture's own note, such as a TLS pass-through or an upstream error. */
  comment: string | null;
  /** Passed through without decryption (ADR-0034): a CONNECT whose content was never seen. */
  passthrough: boolean;
  /** Why the Node recorded it as failed, such as `not_decrypted`; null when it did not. */
  failure: string | null;
  /** The capture's id of the exchange (`_id`), by which a live view replaces it; null if none. */
  id: string | null;
  /** A pass-through tunnel still open when it was read: its size and time come at the close. */
  open: boolean;
  /** Where its time went (DBG-011); null when the capture does not say. */
  timings: HarTimings | null;
  /** The Node left the bodies out: together they were too large for one answer. */
  bodiesOmitted: boolean;
}

/**
 * HAR `timings` in ms. Null is a phase that did not happen here (HAR's -1): no lookup through a
 * tunnel, no TLS for plain HTTP, no connection for a mock. `connect` includes `ssl`.
 */
export interface HarTimings {
  dns: number | null;
  connect: number | null;
  ssl: number | null;
  send: number | null;
  wait: number | null;
  receive: number | null;
}

/** The phases in the order they happen, with what the panel calls them. */
export const TIMING_PHASES: { key: keyof HarTimings; label: string }[] = [
  { key: 'dns', label: 'DNS' },
  { key: 'connect', label: 'Connect' },
  { key: 'ssl', label: 'TLS' },
  { key: 'send', label: 'Send' },
  { key: 'wait', label: 'Wait' },
  { key: 'receive', label: 'Receive' },
];

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const headers = (v: unknown): HarHeader[] =>
  Array.isArray(v)
    ? v
        .filter((h) => h && typeof h === 'object')
        .map((h: any) => ({ name: str(h.name), value: str(h.value) }))
    : [];

function timingsOf(v: unknown): HarTimings | null {
  if (!v || typeof v !== 'object') return null;
  const t = v as Record<string, unknown>;
  const out: HarTimings = {
    dns: num(t.dns),
    connect: num(t.connect),
    ssl: num(t.ssl),
    send: num(t.send),
    wait: num(t.wait),
    receive: num(t.receive),
  };
  return Object.values(out).some((x) => x !== null) ? out : null;
}

/** The rows of a parsed HAR; anything that is not a HAR gives none. */
export function harRows(har: unknown): HarRow[] {
  const entries = (har as any)?.log?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) => e && typeof e === 'object').map((e, index) => harRow(e, index));
}

/**
 * A live view's rows after a read (DBG-009): an entry whose `_id` is shown already replaces it
 * in place (an open tunnel that closed, say), a new one is added at the end. Entries without an
 * id are added as they are. At most `max` rows are kept, the oldest dropped first.
 */
export function mergeHarRows(rows: HarRow[], entries: unknown[], max = 5000): HarRow[] {
  const next = rows.slice();
  const at = new Map<string, number>();
  next.forEach((r, i) => r.id !== null && at.set(r.id, i));
  let index = next.reduce((m, r) => Math.max(m, r.index + 1), 0);
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const id = str((e as any)._id) || null;
    const known = id === null ? undefined : at.get(id);
    if (known !== undefined) {
      // Same key as before, so the table keeps the row (and an open one stays open).
      next[known] = harRow(e, next[known]!.index);
    } else {
      if (id !== null) at.set(id, next.length);
      next.push(harRow(e, index++));
    }
  }
  return next.length > max ? next.slice(next.length - max) : next;
}

/** One HAR entry as a row; `index` is its key. */
export function harRow(e: any, index: number): HarRow {
  const url = str(e.request?.url);
  let host = '';
  let path = url;
  try {
    const u = new URL(url);
    host = u.host;
    path = `${u.pathname}${u.search}`;
  } catch {
    /* not an absolute URL: show it whole */
  }
  const status = num(e.response?.status) ?? 0;
  const content = e.response?.content ?? {};
  return {
    index,
    startedAt: str(e.startedDateTime) || null,
    method: str(e.request?.method) || '?',
    url,
    host,
    path,
    status,
    statusText: str(e.response?.statusText),
    mimeType: str(content.mimeType).split(';')[0]!.trim(),
    size: num(content.size) ?? num(e.response?.bodySize),
    timeMs: num(e.time),
    requestHeaders: headers(e.request?.headers),
    responseHeaders: headers(e.response?.headers),
    requestBody: str(e.request?.postData?.text) || null,
    // A base64 body is binary: its text would be noise, so it is left out.
    responseBody: content.encoding === 'base64' ? null : str(content.text) || null,
    comment: str(e.comment) || null,
    passthrough: e._passthrough === true,
    failure: str(e._failure) || null,
    id: str(e._id) || null,
    open: e._open === true,
    timings: timingsOf(e.timings),
    bodiesOmitted: e._bodiesOmitted === true,
  };
}

/**
 * The rows the table draws when there are more than `max`: a finished capture's first ones, but a
 * live view's newest, so traffic that arrives after the first `max` is never out of sight.
 */
export function visibleRows(rows: HarRow[], max: number, live: boolean): HarRow[] {
  if (rows.length <= max) return rows;
  return live ? rows.slice(rows.length - max) : rows.slice(0, max);
}

/**
 * A failed exchange: one the Node recorded as failed, a 4xx or 5xx status, or no response. A
 * pass-through tunnel has status 0 by nature (its content is never seen), so that alone is not a
 * failure.
 */
export const harFailed = (r: HarRow): boolean =>
  r.failure !== null || r.status >= 400 || (r.status === 0 && !r.passthrough);

/**
 * The app refused the Node's certificate for this host, so its HTTPS went by unread. A row's
 * edge still marks it, but it is counted apart from failures: the app's own request was not
 * what failed, and the remedy (trusting the lab's CA) is not the app's.
 */
export const harNotDecrypted = (r: HarRow): boolean => r.failure === 'not_decrypted';

/**
 * The port spoke no TLS, so the Node refused the phone's HTTPS attempt and a browser went on over
 * `http://` (ADR-0034, 2026-12-15). Not a failed request: the page itself loaded.
 */
export const harNotTls = (r: HarRow): boolean => r.failure === 'not_tls';

/** What the panel counts and filters as failed: a failed exchange, not an unread one. */
export const harRequestFailed = (r: HarRow): boolean =>
  harFailed(r) && !harNotDecrypted(r) && !harNotTls(r);

/** Whether every word of `query` appears in the row's method, URL, status or type. */
export function harMatches(r: HarRow, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = `${r.method} ${r.url} ${r.status} ${r.mimeType}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}
