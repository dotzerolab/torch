// What happens to a handoff after it is released: a recipient moves their own status, the sender cancels it or closes it
// for someone. Status model (a recipient's step, in this order): new, downloaded, working, done. A move forward is
// allowed from any step (new straight to working), the same status again is a no-op, a reopen takes done back to working
// and clears the close, and every other step back is 409 `invalid_transition`. Rows are changed under their own lock, so
// two calls at once end in a state one of them could have made.
import {
  type HandoffAttachmentRow,
  type HandoffStatus,
  handoff,
  handoffRecipient,
} from '@torch/shared/db/schema';
import { canManageHandoff, canSetHandoffStatus } from '@torch/shared/permissions';
import { and, eq, inArray } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { FileStorage } from '../files/storage.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { loadHandoffDtos, type RecipientDto } from './dto.ts';
import {
  failureOf,
  type HandoffResult,
  IssueRefusal,
  invalidRecipient,
  refusal,
  refuse,
} from './errors.ts';
import { recordHandoffEvent } from './events.ts';
import { finishRemoval, queueHandoffFiles } from './files/removal.ts';
import { loadHandoffAccess } from './query.ts';

type Clock = { now?: () => Date };

const RANK: Record<HandoffStatus, number> = { new: 0, downloaded: 1, working: 2, done: 3 };

/** The answer for a step: the status it ends in, or null when the step is refused. `same` is the no-op. */
function transition(from: HandoffStatus, to: HandoffStatus): 'same' | 'change' | null {
  if (from === to) return 'same';
  if (from === 'done' && to === 'working') return 'change'; // a reopen
  return RANK[to] > RANK[from] ? 'change' : null;
}

/**
 * Moves the actor's own recipient row to `status`. Only the recipient, only while they can read the handoff (released,
 * not canceled): anybody else, the sender included, gets 404. `done` stamps `done_at`; a reopen clears it and any close
 * the sender made.
 */
export async function setRecipientStatus(
  orm: Orm,
  actor: ClientActor,
  handoffId: string,
  status: Exclude<HandoffStatus, 'new'>,
  opts: Clock = {},
): Promise<HandoffResult<RecipientDto>> {
  const now = (opts.now ?? (() => new Date()))();
  try {
    return await orm.transaction(async (tx) => {
      const found = await loadHandoffAccess(tx, actor, handoffId);
      if (!found || !canSetHandoffStatus(actor, found.access, actor.memberId)) {
        throw refusal('not_found', 404);
      }
      const [mine] = await tx
        .select()
        .from(handoffRecipient)
        .where(
          and(
            eq(handoffRecipient.handoffId, handoffId),
            eq(handoffRecipient.memberId, actor.memberId),
          ),
        )
        .for('update');
      if (!mine) throw refusal('not_found', 404);
      const step = transition(mine.status, status);
      if (step === null) throw refusal('invalid_transition', 409);
      if (step === 'change') {
        const reopened = mine.status === 'done';
        await tx
          .update(handoffRecipient)
          .set({
            status,
            statusChangedAt: now,
            ...(status === 'downloaded' ? { downloadedAt: mine.downloadedAt ?? now } : {}),
            ...(status === 'done' ? { doneAt: now } : {}),
            ...(reopened ? { doneAt: null, closedBySenderAt: null } : {}),
          })
          .where(
            and(
              eq(handoffRecipient.handoffId, handoffId),
              eq(handoffRecipient.memberId, actor.memberId),
            ),
          );
      }
      if (step === 'change') {
        await recordHandoffEvent(tx, actor, {
          type: 'handoff.recipient_status_changed',
          handoffId,
          recipientId: actor.memberId,
          from: mine.status,
          to: status,
        });
      }
      const [dto] = await loadHandoffDtos(tx, actor, [handoffId]);
      const own = dto?.recipients.find((r) => r.member.id === actor.memberId);
      if (!own) throw new Error('a recipient row could not be read back');
      return { ok: true as const, value: own };
    });
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}

/**
 * Cancels a handoff: the sender, released or not. It leaves every inbox at once; an unreleased one is never released.
 * Canceling a canceled handoff changes nothing. Anyone but the sender gets 404.
 */
export async function cancelHandoff(
  orm: Orm,
  actor: ClientActor,
  handoffId: string,
  opts: Clock & { storage?: FileStorage } = {},
): Promise<HandoffResult<{ id: string }>> {
  const now = (opts.now ?? (() => new Date()))();
  let queued: HandoffAttachmentRow[] = [];
  const result = await orm.transaction(async (tx) => {
    // Locking the handoff queues this behind a release in flight and keeps the next release from taking it.
    const found = await loadHandoffAccess(tx, actor, handoffId, { lock: true });
    if (!found || !canManageHandoff(actor, found.access)) return refuse('not_found', 404);
    if (found.row.canceledAt === null) {
      await tx
        .update(handoff)
        .set({ canceledAt: now })
        .where(and(eq(handoff.workspaceId, actor.workspaceId), eq(handoff.id, handoffId)));
      // An unreleased handoff never existed for events: its cancel says nothing to anybody.
      if (found.row.releasedAt !== null) {
        await recordHandoffEvent(tx, actor, { type: 'handoff.canceled', handoffId });
      }
      // A canceled handoff keeps no file: they are detached and queued for removal, the objects go after the commit.
      queued = await queueHandoffFiles(tx, actor.workspaceId, handoffId);
    }
    return { ok: true as const, value: { id: handoffId } };
  });
  if (opts.storage) {
    for (const row of queued) await finishRemoval(orm, opts.storage, row);
  }
  return result;
}

/**
 * Closes a handoff for some recipients (the named ones, or every one who has not closed it): status `done`, marked as a
 * close by the sender. It is quiet: no notification, no mail, and the recipient can reopen it. The sender only; the
 * handoff must be released and not canceled. A name that is not a recipient is 422.
 */
export async function closeFor(
  orm: Orm,
  actor: ClientActor,
  handoffId: string,
  recipientIds?: string[],
  opts: Clock = {},
): Promise<HandoffResult<{ closed: string[] }>> {
  const now = (opts.now ?? (() => new Date()))();
  try {
    return await orm.transaction(async (tx) => {
      const found = await loadHandoffAccess(tx, actor, handoffId);
      if (!found || !canManageHandoff(actor, found.access) || found.row.canceledAt !== null) {
        throw refusal('not_found', 404);
      }
      if (found.row.releasedAt === null) throw refusal('not_released', 409);
      const named = recipientIds ? [...new Set(recipientIds)] : null;
      if (named?.some((id) => !found.access.recipientIds.includes(id))) throw invalidRecipient();

      const rows = await tx
        .select()
        .from(handoffRecipient)
        .where(
          and(
            eq(handoffRecipient.handoffId, handoffId),
            named ? inArray(handoffRecipient.memberId, named) : undefined,
          ),
        )
        .for('update');
      const open = rows.filter((row) => row.status !== 'done');
      if (open.length > 0) {
        await tx
          .update(handoffRecipient)
          .set({ status: 'done', statusChangedAt: now, doneAt: now, closedBySenderAt: now })
          .where(
            and(
              eq(handoffRecipient.handoffId, handoffId),
              inArray(
                handoffRecipient.memberId,
                open.map((row) => row.memberId),
              ),
            ),
          );
      }
      if (open.length > 0) {
        await recordHandoffEvent(tx, actor, {
          type: 'handoff.closed_for',
          handoffId,
          recipientIds: open.map((row) => row.memberId),
        });
      }
      return { ok: true as const, value: { closed: open.map((row) => row.memberId) } };
    });
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}
