// Taking handoff files out: a row first becomes a "queued removal" (pending, detached from any handoff, created at the
// epoch, so the 24-hour rule of the cleanup job picks it up), then, after the commit, the objects and the row go. If
// that last step fails the cleanup job tries again, so nothing is left dangling either way, and an object is never
// removed before the database says it should be.
import { type HandoffAttachmentRow, handoffAttachment } from '@torch/shared/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import type { Orm, Tx } from '../../db.ts';
import { stagingKeyOf } from '../../files/keys.ts';
import type { FileStorage } from '../../files/storage.ts';

/** The created-at of a row that queued its own removal: older than any limit, so the next cleanup run takes it. */
export const QUEUED_AT = new Date(0);

/** Turns a row into a queued removal: pending, detached, as old as can be, never counted, never completable. */
export const queueRemoval = (tx: Tx, row: HandoffAttachmentRow) =>
  tx
    .update(handoffAttachment)
    .set({ status: 'pending', readyAt: null, handoffId: null, createdAt: QUEUED_AT })
    .where(
      and(eq(handoffAttachment.workspaceId, row.workspaceId), eq(handoffAttachment.id, row.id)),
    );

/** Queues the removal of every file of a handoff (a cancel, an undo) and returns them for `finishRemoval`. */
export async function queueHandoffFiles(
  tx: Tx,
  workspaceId: string,
  handoffId: string,
): Promise<HandoffAttachmentRow[]> {
  const rows = await tx
    .select()
    .from(handoffAttachment)
    .where(
      and(
        eq(handoffAttachment.workspaceId, workspaceId),
        eq(handoffAttachment.handoffId, handoffId),
      ),
    )
    .for('update');
  for (const row of rows) await queueRemoval(tx, row);
  return rows;
}

/**
 * After the commit: removes the staged object (it may have been sent again), then the published one, then the row. A
 * failure leaves the queued row for the cleanup job, which removes both keys again.
 */
export async function finishRemoval(
  orm: Orm,
  storage: FileStorage,
  row: HandoffAttachmentRow,
): Promise<void> {
  try {
    await storage.remove(stagingKeyOf(row.workspaceId, row.id));
    await storage.remove(row.storageKey);
    await orm
      .delete(handoffAttachment)
      .where(
        and(
          eq(handoffAttachment.workspaceId, row.workspaceId),
          eq(handoffAttachment.id, row.id),
          eq(handoffAttachment.status, 'pending'),
          isNull(handoffAttachment.handoffId),
        ),
      );
  } catch {
    // The queued row stays; the next cleanup run removes the objects and the row.
  }
}
