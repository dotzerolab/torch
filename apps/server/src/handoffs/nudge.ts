// A nudge is the sender asking a recipient to look at a handoff again. At most one per hour per recipient per handoff:
// the rule lives in this one function, under a lock of the recipient row, and nothing else writes `nudge_count` or
// `last_nudged_at` (a test reads the sources to keep it so). The sender only; the handoff must be released and not
// canceled.
import { handoffRecipient } from '@torch/shared/db/schema';
import { NUDGE_INTERVAL_SECONDS } from '@torch/shared/handoff';
import { canManageHandoff } from '@torch/shared/permissions';
import { and, eq } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import {
  failureOf,
  type HandoffResult,
  IssueRefusal,
  invalidRecipient,
  refusal,
} from './errors.ts';
import { recordHandoffEvent } from './events.ts';
import { loadHandoffAccess } from './query.ts';

export type NudgeResult = {
  nudged: { recipientId: string; nudgeCount: number; nextAllowedAt: string }[];
  skipped: { recipientId: string; reason: 'too_soon' | 'closed'; retryAfterSeconds?: number }[];
};

/**
 * Nudges one recipient (`recipientId`) or every recipient who has not finished. A named recipient who was nudged less
 * than an hour ago is a refusal, 429 `nudge_too_soon` with `details.retryAfterSeconds`; for everybody the ones under
 * the limit are skipped and listed, never an error. Exactly an hour later is allowed.
 */
export async function nudgeHandoff(
  orm: Orm,
  actor: ClientActor,
  handoffId: string,
  recipientId?: string,
  opts: { now?: () => Date } = {},
): Promise<HandoffResult<NudgeResult>> {
  const now = (opts.now ?? (() => new Date()))();
  try {
    return await orm.transaction(async (tx) => {
      const found = await loadHandoffAccess(tx, actor, handoffId);
      if (!found || !canManageHandoff(actor, found.access) || found.row.canceledAt !== null) {
        throw refusal('not_found', 404);
      }
      if (found.row.releasedAt === null) throw refusal('not_released', 409);
      if (recipientId !== undefined && !found.access.recipientIds.includes(recipientId)) {
        throw invalidRecipient();
      }

      // The row locks queue two nudges at once: the second reads the first one's `last_nudged_at`.
      const rows = await tx
        .select()
        .from(handoffRecipient)
        .where(
          and(
            eq(handoffRecipient.handoffId, handoffId),
            recipientId ? eq(handoffRecipient.memberId, recipientId) : undefined,
          ),
        )
        .for('update');

      const result: NudgeResult = { nudged: [], skipped: [] };
      const due: string[] = [];
      for (const row of rows) {
        if (row.status === 'done') {
          result.skipped.push({ recipientId: row.memberId, reason: 'closed' });
          continue;
        }
        const allowedAt = row.lastNudgedAt
          ? row.lastNudgedAt.getTime() + NUDGE_INTERVAL_SECONDS * 1000
          : null;
        if (allowedAt !== null && allowedAt > now.getTime()) {
          const retryAfterSeconds = Math.ceil((allowedAt - now.getTime()) / 1000);
          if (recipientId) {
            throw refusal('nudge_too_soon', 429, { details: { retryAfterSeconds } });
          }
          result.skipped.push({ recipientId: row.memberId, reason: 'too_soon', retryAfterSeconds });
          continue;
        }
        due.push(row.memberId);
        result.nudged.push({
          recipientId: row.memberId,
          nudgeCount: row.nudgeCount + 1,
          nextAllowedAt: new Date(now.getTime() + NUDGE_INTERVAL_SECONDS * 1000).toISOString(),
        });
      }
      for (const memberId of due) {
        const next = result.nudged.find((n) => n.recipientId === memberId)?.nudgeCount ?? 1;
        await tx
          .update(handoffRecipient)
          .set({ nudgeCount: next, lastNudgedAt: now })
          .where(
            and(eq(handoffRecipient.handoffId, handoffId), eq(handoffRecipient.memberId, memberId)),
          );
        await recordHandoffEvent(tx, actor, {
          type: 'handoff.nudged',
          handoffId,
          recipientId: memberId,
          nudgeCount: next,
        });
      }
      return { ok: true as const, value: result };
    });
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}
