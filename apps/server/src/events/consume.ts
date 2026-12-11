// The system reader of the outbox, for the notification consumer (and any later one): the committed events of ONE
// workspace after a number, in number order, with no actor and no team filter. The API reader (`readEvents`, read.ts)
// is actor-scoped and stays as it is; this one never reaches a client, so what it returns is judged by the code that
// calls it.
//
// It runs inside the caller's transaction, at read committed. The head (`event_sequence.last_seq`) is read FIRST and the
// rows only up to it, so every number at or below the head belongs to a transaction that had already committed when the
// head was read (numbers are given at commit, in one step with the head). A later statement therefore sees all of them:
// nothing below the head can appear late, and a caller that moves its cursor to the last row it got never skips a row.
import { event, eventSequence } from '@torch/shared/db/schema';
import { and, asc, eq, gt, lte } from 'drizzle-orm';
import type { Tx } from '../db.ts';

export type EventRow = typeof event.$inferSelect;

export const MAX_EVENT_ROWS = 500;

export type EventRows = {
  rows: EventRow[];
  /** The last number given out in the workspace when the read began. */
  head: number;
  /** Every number at or below this one has been removed by the retention job. */
  pruned: number;
};

export async function readEventRows(
  tx: Tx,
  workspaceId: string,
  afterSeq: number,
  limit: number,
): Promise<EventRows> {
  const [sequence] = await tx
    .select({ head: eventSequence.lastSeq, pruned: eventSequence.prunedThrough })
    .from(eventSequence)
    .where(eq(eventSequence.workspaceId, workspaceId));
  const head = sequence?.head ?? 0;
  const pruned = sequence?.pruned ?? 0;
  const start = Math.max(afterSeq, pruned);
  if (head <= start) return { rows: [], head, pruned };
  const rows = await tx
    .select()
    .from(event)
    .where(and(eq(event.workspaceId, workspaceId), gt(event.seq, start), lte(event.seq, head)))
    .orderBy(asc(event.seq))
    .limit(Math.min(Math.max(limit, 1), MAX_EVENT_ROWS));
  return { rows, head, pruned };
}
