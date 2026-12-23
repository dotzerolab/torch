// The call log: one row per tool call a connected client makes, written after the call and awaited. A row holds who
// (member, token, connection, client name), which tool, how it went and how long it took. Never the arguments, the
// answer, or the ids of what the call touched: `mcp_call` has no column for them. Rows live 90 days (the cleanup job).
//
// A log that cannot be written must not take a call down with it: `recordMcpCall` never throws; it says what failed
// (the class and the Postgres code, never the message, which carries the SQL and its parameters).
import { mcpCall, member } from '@torch/shared/db/schema';
import type { McpCallDto } from '@torch/shared/mcp-access';
import { type Actor, canSeeMcpCalls } from '@torch/shared/permissions';
import { and, desc, eq, type SQL, sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { refuse, succeed } from '../util/refusal.ts';
import type { ServiceResult } from '../util/result.ts';
import { isUuid } from '../util/uuid.ts';

export type McpCallOutcome = McpCallDto['outcome'];

export type McpCallRow = {
  workspaceId: string;
  memberId: string;
  tokenId: string;
  grantId: string | null;
  clientName: string;
  tool: string;
  outcome: McpCallOutcome;
  durationMs: number;
};

/** The pg error code of a failure, also through Drizzle's wrapper; empty when there is none. */
function codeOf(error: unknown): string {
  for (const candidate of [error, (error as { cause?: unknown } | undefined)?.cause]) {
    const code = (candidate as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string') return code;
  }
  return '';
}

export async function recordMcpCall(orm: Orm, row: McpCallRow): Promise<void> {
  try {
    await orm.insert(mcpCall).values({
      workspaceId: row.workspaceId,
      memberId: row.memberId,
      tokenId: row.tokenId,
      grantId: row.grantId,
      clientName: row.clientName,
      tool: row.tool,
      outcome: row.outcome,
      durationMs: row.durationMs,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'non-error thrown';
    console.error(`mcp call log failed: ${name} ${codeOf(error)}`.trimEnd());
  }
}

/** A flood is one row per token per minute, not one per refused request. */
export function createRateLimitedLogGate(now: () => Date): (tokenId: string) => boolean {
  const WINDOW_MS = 60_000;
  const MAX_KEYS = 10_000;
  const last = new Map<string, number>();
  return (tokenId) => {
    const at = now().getTime();
    const before = last.get(tokenId);
    if (before !== undefined && at - before < WINDOW_MS) return false;
    if (last.size >= MAX_KEYS) {
      for (const [key, time] of last) if (at - time >= WINDOW_MS) last.delete(key);
      // Still full: the oldest key goes (a Map iterates in insertion order).
      const oldest = last.keys().next().value;
      if (last.size >= MAX_KEYS && oldest !== undefined) last.delete(oldest);
    }
    last.delete(tokenId);
    last.set(tokenId, at);
    return true;
  };
}

// ---- reading the history ----

export type McpCallPage = { items: McpCallDto[]; nextCursor: string | null };

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
// A cursor is the creation time of the last row of a page, with microseconds (a JavaScript Date keeps milliseconds
// only), and its id. Opaque to callers.
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const encodeCursor = (stamp: string, id: string) =>
  Buffer.from(`${stamp}|${id}`, 'utf8').toString('base64url');

function decodeCursor(cursor: string): { stamp: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  const [stamp, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !stamp || !id || !STAMP.test(stamp) || !isUuid(id)) return null;
  return { stamp, id };
}

/**
 * The call history of one member, newest first: the actor's own by default, anybody's for an owner or admin
 * (`canSeeMcpCalls`). Somebody else's history, a member of another workspace and an id that is nobody are one answer:
 * 404. Reads the actor's workspace only.
 */
export async function listMcpCalls(
  orm: Orm,
  actor: Actor,
  opts: { memberId?: string; cursor?: string; limit?: number },
): Promise<ServiceResult<McpCallPage>> {
  const memberId = opts.memberId ?? actor.memberId;
  if (!isUuid(memberId)) return refuse('not_found', 404);
  if (!canSeeMcpCalls(actor, { workspaceId: actor.workspaceId, memberId })) {
    return refuse('not_found', 404);
  }
  const limit = opts.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    return refuse('invalid_input', 400);
  const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
  if (opts.cursor !== undefined && !cursor) return refuse('invalid_input', 400);

  // An admin asking for a member that is not in the workspace gets the same 404.
  const [exists] = await orm
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, memberId)))
    .limit(1);
  if (!exists) return refuse('not_found', 404);

  const before: SQL | undefined = cursor
    ? sql`(${mcpCall.createdAt}, ${mcpCall.id}) < (${cursor.stamp}::timestamptz, ${cursor.id}::uuid)`
    : undefined;
  const rows = await orm
    .select({
      id: mcpCall.id,
      memberId: mcpCall.memberId,
      clientName: mcpCall.clientName,
      tool: mcpCall.tool,
      outcome: mcpCall.outcome,
      durationMs: mcpCall.durationMs,
      createdAt: mcpCall.createdAt,
      stamp: sql<string>`to_char(${mcpCall.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(mcpCall)
    .where(and(eq(mcpCall.workspaceId, actor.workspaceId), eq(mcpCall.memberId, memberId), before))
    .orderBy(desc(mcpCall.createdAt), desc(mcpCall.id))
    .limit(limit + 1);
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return succeed({
    items: shown.map(({ stamp: _stamp, createdAt, ...row }) => ({
      ...row,
      createdAt: createdAt.toISOString(),
    })),
    nextCursor: rows.length > limit && last ? encodeCursor(last.stamp, last.id) : null,
  });
}
