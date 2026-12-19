/**
 * The cursor of a list of tests whose order follows their verdicts (docs/adr/0064). A report can
 * change a verdict while somebody is paging, and a test then moves behind the cursor and would be
 * on no page. So a cursor carries, besides its last row's place, a fingerprint of the list it was
 * given for: a list that reads differently now is answered 409, and the client starts again.
 * A cursor grants nothing: every page is authorised as if it were the first.
 */
import { createHash } from 'crypto';
import { TEST_ID_MAX, VARIANT_MAX } from './identity';

export interface ListCursor {
  /** Which list and filters it belongs to (`bindingOf`). */
  h: string;
  /** The list's fingerprint (`fingerprintSql`) when the cursor was given. */
  f: string;
  /** The last row's place: its rank, test id and variant. */
  r: number;
  t: string;
  v: string;
}

/**
 * The longest cursor given: JSON writes a UTF-16 unit in at most 6 bytes (`\u0001`), the rest of
 * the object is under 100, and base64 makes 4 characters of 3 bytes.
 */
const CURSOR_MAX = Math.ceil((((TEST_ID_MAX + VARIANT_MAX) * 6 + 100) * 4) / 3);

/** A short name for a list and its filters, whatever their length. */
export function bindingOf(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 16);
}

/**
 * An aggregate that changes when any row's `columns` do, whatever the order of the rows: a sum of
 * hashes, so nothing is sorted for it. It detects change and protects nothing.
 */
export const fingerprintSql = (columns: string): string =>
  `COALESCE(sum(hashtextextended(ROW(${columns})::text, 0)), 0)::text`;

export function encodeCursor(c: ListCursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

/** The cursor, or null when it is not one this list gave for these filters. */
export function decodeCursor(text: string, binding: string): ListCursor | null {
  if (text.length > CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const c = value as Partial<ListCursor>;
  const key = (v: unknown, max: number) =>
    typeof v === 'string' && v.length <= max && !v.includes('\u0000');
  const ok =
    c.h === binding &&
    typeof c.f === 'string' &&
    /^-?\d{1,40}$/.test(c.f) &&
    Number.isInteger(c.r) &&
    c.r! >= 0 &&
    c.r! < 100 &&
    key(c.t, TEST_ID_MAX) &&
    key(c.v, VARIANT_MAX);
  return ok ? (c as ListCursor) : null;
}
