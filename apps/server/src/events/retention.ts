// Retention of the outbox (spec section 11: 90 days). Events are removed as a prefix by number, never row by row by age,
// so `event_sequence.pruned_through` can mean exactly one thing: every event at or below it is gone and every event
// above it is still there. A reader whose cursor is below it is answered 410 (`readEvents`).
import { event, eventSequence } from '@torch/shared/db/schema';
import { and, asc, eq, isNotNull, lte, sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';

export const EVENT_RETENTION_DAYS = 90;
/** Rows removed per transaction: the sequence row of the workspace is held for one batch, never for the whole backlog. */
export const EVENT_PRUNE_BATCH = 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Removes the events older than `days` before `now`, in batches of `batchSize` rows, one transaction per batch, and
 * returns how many went. A batch is the first rows of a workspace by number, cut at the first one that is not old
 * (a newer event ahead of an older one, from a clock that moved back, keeps everything behind it until it is old too).
 * It deletes them and moves `pruned_through` up in the same transaction, so a snapshot sees both or neither. The
 * delete comes first and the update of the sequence row last: the row is locked for the end of the batch only, and a
 * writer whose commit needs it waits for that, not for the work. Running it again at the same `now` removes nothing.
 */
export async function pruneEvents(
  orm: Orm,
  now: Date,
  days = EVENT_RETENTION_DAYS,
  batchSize = EVENT_PRUNE_BATCH,
): Promise<number> {
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const workspaces = await orm
    .select({ workspaceId: eventSequence.workspaceId })
    .from(eventSequence)
    .where(sql`${eventSequence.lastSeq} > ${eventSequence.prunedThrough}`)
    .orderBy(asc(eventSequence.workspaceId));

  let removed = 0;
  for (const { workspaceId } of workspaces) {
    for (;;) {
      const batch = await pruneBatch(orm, workspaceId, cutoff, batchSize);
      removed += batch.removed;
      // A batch that was not full reached the first row that is not old (or the end): nothing more to do here.
      if (batch.removed < batchSize) break;
    }
  }
  return removed;
}

async function pruneBatch(
  orm: Orm,
  workspaceId: string,
  cutoff: Date,
  batchSize: number,
): Promise<{ removed: number }> {
  return orm.transaction(async (tx) => {
    const head = await tx
      .select({ seq: event.seq, occurredAt: event.occurredAt })
      .from(event)
      .where(and(eq(event.workspaceId, workspaceId), isNotNull(event.seq)))
      .orderBy(asc(event.seq))
      .limit(batchSize);

    let upTo = 0;
    let count = 0;
    for (const row of head) {
      if (row.seq === null || row.occurredAt.getTime() >= cutoff.getTime()) break;
      upTo = row.seq;
      count++;
    }
    if (count === 0) return { removed: 0 };

    await tx.delete(event).where(and(eq(event.workspaceId, workspaceId), lte(event.seq, upTo)));
    await tx
      .update(eventSequence)
      .set({ prunedThrough: sql`greatest(${eventSequence.prunedThrough}, ${upTo})` })
      .where(eq(eventSequence.workspaceId, workspaceId));
    return { removed: count };
  });
}
