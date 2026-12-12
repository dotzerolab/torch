// The consumer of the outbox that makes notifications (spec section 11 and 14, plan decision D-3). It reads the events of a
// workspace after its cursor, in number order, turns each into notifications by the kinds in kinds.ts, and moves the
// cursor, all in ONE transaction per batch:
// - the cursor row is locked (`for update`), so two processes never work the same batch;
// - a notification is inserted `on conflict (recipient_id, dedupe_key) do nothing`, so a crash between the insert and the
//   cursor, or a second run, writes nothing twice (a crash rolls both back anyway); the mail rows of the notifications just
//   made are queued in the same transaction (`email/outbox.ts`);
// - the cursor moves to the last event READ, whether or not it made a notification, so an event with no kind is skipped
//   and never read again. Events are numbered gaplessly in commit order (migration 0009), so it never skips one.
// Nothing here knows how an issue or a comment is written: the events are the whole contract, and the code that writes
// them does not change.
import { notification, notificationCursor } from '@torch/shared/db/schema';
import { eq, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { queueEmails } from '../email/outbox.ts';
import { readEventRows } from '../events/consume.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { type Draft, NOTIFICATION_KINDS, type NotificationKind } from './kinds.ts';
import { makeLookups } from './lookups.ts';

const DEFAULT_BATCH = 200;
const KINDS = Object.entries(NOTIFICATION_KINDS) as [
  NotificationKind,
  (typeof NOTIFICATION_KINDS)[NotificationKind],
][];

export type ConsumeOptions = {
  /** Events per transaction (at most 500). */
  batch?: number;
  /** One line per notable thing; never the content of an event or a notification. */
  log?: (line: string) => void;
};

/**
 * Makes the notifications of every event of the workspace after its cursor. Returns how many events it read. Several
 * processes may call it: they queue on the cursor row.
 */
export async function consumeWorkspace(
  orm: Orm,
  workspaceId: string,
  opts: ConsumeOptions = {},
): Promise<{ processed: number }> {
  const batch = opts.batch ?? DEFAULT_BATCH;
  const log = opts.log ?? ((line: string) => console.warn(line));
  let processed = 0;
  for (;;) {
    const read = await orm.transaction((tx) => consumeBatch(tx, workspaceId, batch, log));
    processed += read;
    if (read < Math.min(batch, 500)) return { processed };
  }
}

async function consumeBatch(
  tx: Tx,
  workspaceId: string,
  batch: number,
  log: (line: string) => void,
): Promise<number> {
  // A workspace with no cursor yet starts at the oldest event that is kept.
  const start = await readEventRows(tx, workspaceId, 0, 1);
  await tx
    .insert(notificationCursor)
    .values({ workspaceId, lastSeq: start.pruned })
    .onConflictDoNothing();
  const [cursor] = await tx
    .select()
    .from(notificationCursor)
    .where(eq(notificationCursor.workspaceId, workspaceId))
    .for('update');
  if (!cursor) throw new Error('notification cursor could not be read');

  let after = cursor.lastSeq;
  const { rows, pruned } = await readEventRows(tx, workspaceId, after, batch);
  if (after < pruned) {
    // The events between the cursor and the pruned prefix are gone: nothing can be made from them. Say how many.
    log(
      `notifications: ${pruned - after} events of workspace ${workspaceId} were pruned before they were read`,
    );
    after = pruned;
  }
  if (rows.length === 0) {
    if (after !== cursor.lastSeq) {
      await tx
        .update(notificationCursor)
        .set({ lastSeq: after })
        .where(eq(notificationCursor.workspaceId, workspaceId));
    }
    return 0;
  }

  const lookups = makeLookups(tx, workspaceId);
  const drafts = new Map<string, Draft>();
  for (const row of rows) {
    for (const [, definition] of KINDS) {
      if (!definition.events.includes(row.type)) continue;
      for (const draft of await definition.build(row, lookups)) {
        // The person who caused the change is not told about it; only active people are told anything.
        if (draft.recipientId === row.actorId) continue;
        const person = await lookups.member(draft.recipientId);
        if (person?.kind !== 'person' || person.deactivated) continue;
        drafts.set(`${draft.recipientId}\u0000${draft.dedupeKey}`, draft);
      }
    }
  }
  if (drafts.size > 0) {
    const made = await tx
      .insert(notification)
      .values(
        [...drafts.values()].map((draft) => ({
          workspaceId,
          recipientId: draft.recipientId,
          kind: draft.kind,
          actorId: draft.actorId,
          issueId: draft.issueId ?? null,
          handoffId: draft.handoffId ?? null,
          commentId: draft.commentId ?? null,
          dedupeKey: draft.dedupeKey,
          data: draft.data,
        })),
      )
      .onConflictDoNothing({ target: [notification.recipientId, notification.dedupeKey] })
      .returning({
        id: notification.id,
        recipientId: notification.recipientId,
        kind: notification.kind,
      });
    // The mail of what was just made is queued in this same transaction: no mail without a notification, and a run that
    // finds the notification already there (a conflict returns nothing) queues nothing.
    await queueEmails(tx, workspaceId, made);
  }
  const last = rows.at(-1);
  await tx
    .update(notificationCursor)
    .set({ lastSeq: last?.seq ?? after })
    .where(eq(notificationCursor.workspaceId, workspaceId));
  return rows.length;
}

export type ConsumeAllResult = {
  processed: number;
  /** A workspace that failed does not stop the others; its error name and database code are reported, never its message. */
  failed: { workspaceId: string; name: string; code?: string }[];
};

/** Every workspace whose outbox is ahead of its cursor, each on its own: one that fails leaves the others untouched. */
export async function consumeAll(orm: Orm, opts: ConsumeOptions = {}): Promise<ConsumeAllResult> {
  const due = await orm.execute<{ workspace_id: string }>(sql`
    select s.workspace_id
      from event_sequence s
      left join notification_cursor c on c.workspace_id = s.workspace_id
     where s.last_seq > coalesce(c.last_seq, 0)
     order by s.workspace_id`);
  const result: ConsumeAllResult = { processed: 0, failed: [] };
  for (const { workspace_id: workspaceId } of due.rows) {
    try {
      result.processed += (await consumeWorkspace(orm, workspaceId, opts)).processed;
    } catch (error) {
      const info = databaseErrorInfo(error);
      result.failed.push({
        workspaceId,
        name: error instanceof Error ? error.name : 'Error',
        ...(info.code ? { code: info.code } : {}),
      });
    }
  }
  return result;
}
