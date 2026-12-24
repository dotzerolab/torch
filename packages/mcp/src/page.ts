// Pages of a list tool: `limit` 1-100 (25 by default) and an opaque `cursor`. A cursor carries no authority: the
// service that reads it still checks everything for the person who sends it.
import { z } from 'zod';

export const pageInput = {
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z.string().max(512).optional(),
};

export const pageOutput = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

const VERSION = 1;

/** An opaque cursor: base64url JSON carrying the version of the format. */
export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify({ v: VERSION, d: value })).toString('base64url');
}

/** The value inside a cursor, or null for anything that is not one of ours. */
export function decodeCursor(cursor: string): unknown | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { v, d } = parsed as { v?: unknown; d?: unknown };
    return v === VERSION && d !== undefined ? d : null;
  } catch {
    return null;
  }
}

const STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

/**
 * A time as a keyset cursor carries it: `YYYY-MM-DDTHH:MM:SS.ffffffZ`, microseconds (a JavaScript date keeps
 * milliseconds only) and a real moment. `Date.parse` lets impossible times through (`2026-02-30`, hour `24`) and the
 * database refuses them, so the date is written back and compared with the text. Year `0000` is refused too.
 */
export function isCursorStamp(text: string): boolean {
  const found = STAMP.exec(text);
  if (!found || found[1] === '0000') return false;
  const date = new Date(`${text.slice(0, 19)}.${(found[7] as string).slice(0, 3)}Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === text.slice(0, 19);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The position a keyset cursor `{ u, i }` stands for (the time of the last row of a page and its id, as `isCursorStamp`
 * and a uuid), or null for anything else, extra keys included. The cursor says where to go on and nothing more: what may
 * be read is still decided by the service that gets it.
 */
export function decodeStampCursor(cursor: string): { stamp: string; id: string } | null {
  const decoded = decodeCursor(cursor);
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return null;
  const { u, i, ...rest } = decoded as { u?: unknown; i?: unknown };
  if (Object.keys(rest).length > 0) return null;
  if (typeof u !== 'string' || !isCursorStamp(u)) return null;
  if (typeof i !== 'string' || !UUID.test(i)) return null;
  return { stamp: u, id: i.toLowerCase() };
}
