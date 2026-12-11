// Attaching staged files to a handoff at send. One set-based query reads and locks every file, so a thousand files cost
// one round trip and two sends cannot both take the same file. Every refusal is the same 422 `invalid_attachment`: it
// never says which id failed or whether an id belongs to somebody else.
import { type HandoffAttachmentRow, handoffAttachment } from '@torch/shared/db/schema';
import { MAX_FILES_PER_HANDOFF } from '@torch/shared/mutations/handoff-file';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { refusal } from '../errors.ts';
import type { HandoffLimits } from './limits.ts';

/**
 * The files `ids` (distinct), locked, when every one is a ready file of `senderId` that belongs to no handoff, their
 * folded paths differ, there are at most 1000 and they add up to at most `maxTotalBytes`. Anything else throws a 422
 * `invalid_attachment` (the total says the limit: it is only reached when every id was valid).
 */
export async function lockAttachableFiles(
  tx: Tx,
  workspaceId: string,
  senderId: string,
  ids: readonly string[],
  limits: HandoffLimits,
): Promise<HandoffAttachmentRow[]> {
  if (ids.length === 0) return [];
  if (ids.length > MAX_FILES_PER_HANDOFF) throw refusal('invalid_attachment', 422);
  const rows = await tx
    .select()
    .from(handoffAttachment)
    .where(
      and(eq(handoffAttachment.workspaceId, workspaceId), inArray(handoffAttachment.id, [...ids])),
    )
    .orderBy(asc(handoffAttachment.id))
    .for('update');
  const usable =
    rows.length === ids.length &&
    rows.every(
      (row) => row.uploaderId === senderId && row.status === 'ready' && row.handoffId === null,
    ) &&
    new Set(rows.map((row) => row.pathKey)).size === rows.length;
  if (!usable) throw refusal('invalid_attachment', 422);
  const total = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
  if (total > limits.maxTotalBytes) {
    throw refusal('invalid_attachment', 422, {
      message: 'The files of a handoff are larger than the size limit.',
      details: { maxBytes: limits.maxTotalBytes },
    });
  }
  return rows;
}

/** Puts the locked files in the handoff; a row that is no longer attachable is a bug, not a refusal. */
export async function attachFiles(
  tx: Tx,
  workspaceId: string,
  handoffId: string,
  files: readonly HandoffAttachmentRow[],
): Promise<void> {
  if (files.length === 0) return;
  const attached = await tx
    .update(handoffAttachment)
    .set({ handoffId })
    .where(
      and(
        eq(handoffAttachment.workspaceId, workspaceId),
        inArray(
          handoffAttachment.id,
          files.map((file) => file.id),
        ),
      ),
    )
    .returning({ id: handoffAttachment.id });
  if (attached.length !== files.length)
    throw new Error('a locked handoff file could not be attached');
}
