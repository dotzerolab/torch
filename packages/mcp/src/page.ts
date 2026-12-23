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
