// Send a handoff and take a send back (spec §7, §8). A sent handoff is HELD: `release_at` is 60 seconds ahead and
// `released_at` stays null until the release job publishes it, so until then it is visible to its sender only and no
// event, notification or mail exists. `undoSend` inside the window deletes it. One transaction per call at read
// committed; a refusal is thrown inside it and rolls everything back, the idempotency claim included. No storage call
// happens here.
import {
  type HandoffAttachmentRow,
  handoff,
  handoffCounter,
  handoffRecipient,
  issue,
  member,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { type SendHandoffInput, sendHandoffInput, UNDO_SEND_SECONDS } from '@torch/shared/handoff';
import {
  HANDOFF_DEFAULT_MAX_FILE_BYTES,
  HANDOFF_DEFAULT_MAX_TOTAL_BYTES,
} from '@torch/shared/mutations/handoff-file';
import {
  type Actor,
  canReadHandoff,
  canSeeMember,
  canSeeTeam,
  canSendHandoff,
} from '@torch/shared/permissions';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import type { FileStorage } from '../files/storage.ts';
import { claimIdempotency, requestHashOf, storeIdempotent } from '../mutations/idempotency.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import { type HandoffDto, loadHandoffDtos } from './dto.ts';
import {
  failureOf,
  type HandoffResult,
  IssueRefusal,
  invalidInput,
  invalidRecipient,
  refusal,
  refuse,
} from './errors.ts';
import { attachFiles, lockAttachableFiles } from './files/attach.ts';
import type { HandoffLimits } from './files/limits.ts';
import { finishRemoval, queueHandoffFiles } from './files/removal.ts';

const KEY = /^[\x21-\x7e]{1,128}$/;

type Clock = { now?: () => Date };

/**
 * Who a sender may name, checked against the database as it is now. A person that is missing, in another workspace,
 * deactivated, a service account, the sender themselves or invisible to the sender is the same refusal, so the answer
 * says nothing about who exists.
 */
async function checkRecipients(tx: Orm | Tx, actor: Actor, ids: readonly string[]): Promise<void> {
  const people = await tx
    .select({
      id: member.id,
      workspaceId: member.workspaceId,
      kind: member.kind,
      role: member.role,
      deactivatedAt: member.deactivatedAt,
    })
    .from(member)
    .where(and(eq(member.workspaceId, actor.workspaceId), inArray(member.id, [...ids])));
  const teams = await tx
    .select({ memberId: teamMember.memberId, teamId: teamMember.teamId })
    .from(teamMember)
    .where(
      and(eq(teamMember.workspaceId, actor.workspaceId), inArray(teamMember.memberId, [...ids])),
    );
  const teamsOf = new Map<string, Set<string>>();
  for (const row of teams) {
    const set = teamsOf.get(row.memberId) ?? new Set<string>();
    set.add(row.teamId);
    teamsOf.set(row.memberId, set);
  }
  const byId = new Map(people.map((person) => [person.id, person]));
  for (const id of ids) {
    const person = byId.get(id);
    if (!person) throw invalidRecipient();
    const allowed = canSendHandoff(actor, {
      id: person.id,
      workspaceId: person.workspaceId,
      kind: person.kind,
      deactivated: person.deactivatedAt !== null,
      // A guest receives only from people they can see: judged as the recipient looking at the sender.
      seesActor: canSeeMember(
        {
          workspaceId: person.workspaceId,
          memberId: person.id,
          role: person.role,
          teamIds: teamsOf.get(person.id) ?? new Set(),
        },
        { id: actor.memberId, workspaceId: actor.workspaceId, teamIds: actor.teamIds },
      ),
      visibleToActor: canSeeMember(actor, {
        id: person.id,
        workspaceId: person.workspaceId,
        teamIds: teamsOf.get(person.id) ?? new Set(),
      }),
    });
    if (!allowed) throw invalidRecipient();
  }
}

/** A handoff the sender is a party to, or null: the target of a reply. */
async function readableHandoffId(tx: Orm | Tx, actor: Actor, id: string): Promise<boolean> {
  const [row] = await tx
    .select({
      workspaceId: handoff.workspaceId,
      senderId: handoff.senderId,
      releasedAt: handoff.releasedAt,
      canceledAt: handoff.canceledAt,
    })
    .from(handoff)
    .where(and(eq(handoff.workspaceId, actor.workspaceId), eq(handoff.id, id)));
  if (!row) return false;
  const recipients = await tx
    .select({ memberId: handoffRecipient.memberId })
    .from(handoffRecipient)
    .where(
      and(eq(handoffRecipient.workspaceId, actor.workspaceId), eq(handoffRecipient.handoffId, id)),
    );
  return canReadHandoff(actor, {
    workspaceId: row.workspaceId,
    senderId: row.senderId,
    recipientIds: recipients.map((r) => r.memberId),
    released: row.releasedAt !== null,
    canceled: row.canceledAt !== null,
  });
}

async function canSeeIssue(tx: Orm | Tx, actor: Actor, issueId: string): Promise<boolean> {
  const [row] = await tx
    .select({ teamId: team.id, teamPrivate: team.private })
    .from(issue)
    .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
    .where(and(eq(issue.workspaceId, actor.workspaceId), eq(issue.id, issueId)));
  return (
    !!row &&
    canSeeTeam(actor, { id: row.teamId, workspaceId: actor.workspaceId, private: row.teamPrivate })
  );
}

/**
 * Sends a handoff to one or more people. The `Idempotency-Key` is required: the same person, key and content get the
 * first answer again (a retry after a timeout, a double click) and write nothing; the same key with other content is
 * 422. The handoff is held for 60 seconds (see the top of this file).
 */
export async function sendHandoff(
  orm: Orm,
  requested: ClientActor,
  input: SendHandoffInput,
  opts: { idempotencyKey: string | undefined; limits?: HandoffLimits } & Clock,
): Promise<HandoffResult<HandoffDto>> {
  const key = opts.idempotencyKey;
  if (key === undefined) return refuse('idempotency_key_required', 400);
  if (!KEY.test(key)) {
    return refuse('invalid_input', 400, {
      message: 'Idempotency-Key must be 1 to 128 visible characters.',
    });
  }
  const parsed = sendHandoffInput.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const data = parsed.data;
  const recipientIds = [...new Set(data.recipientIds)].sort();
  const attachmentIds = [...new Set(data.attachmentIds ?? [])].sort();
  const limits = opts.limits ?? {
    maxFileBytes: HANDOFF_DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes: HANDOFF_DEFAULT_MAX_TOTAL_BYTES,
  };
  const now = (opts.now ?? (() => new Date()))();

  try {
    return await orm.transaction(async (tx) => {
      const claim = await claimIdempotency(
        tx,
        requested,
        key,
        requestHashOf({
          op: 'handoff.send',
          title: data.title,
          body: data.body,
          message: data.message ?? null,
          project: data.project ?? null,
          replyToId: data.replyToId ?? null,
          issueId: data.issueId ?? null,
          recipientIds,
          // Only when there are files, so the hash of a send without files is the one it always was.
          ...(attachmentIds.length ? { attachmentIds } : {}),
        }),
      );
      if ('replay' in claim) {
        // Ids only are stored; the answer is rebuilt for the sender, and a handoff taken back since is gone.
        const stored = claim.replay.response as { handoffId?: string } | null;
        const found = stored?.handoffId
          ? await loadHandoffDtos(tx, requested, [stored.handoffId])
          : [];
        const dto = found[0];
        if (!dto || dto.sender.id !== requested.memberId) throw refusal('not_found', 404);
        return { ok: true as const, value: dto, replayed: true as const };
      }

      if (recipientIds.includes(requested.memberId)) throw invalidRecipient();
      await checkRecipients(tx, requested, recipientIds);
      if (data.replyToId && !(await readableHandoffId(tx, requested, data.replyToId))) {
        throw refusal('not_found', 404);
      }
      if (data.issueId && !(await canSeeIssue(tx, requested, data.issueId))) {
        throw refusal('not_found', 404);
      }

      const files = await lockAttachableFiles(
        tx,
        requested.workspaceId,
        requested.memberId,
        attachmentIds,
        limits,
      );

      // One statement: the row lock it takes is held to commit, so concurrent sends are numbered one after the other.
      const [counter] = await tx
        .insert(handoffCounter)
        .values({ workspaceId: requested.workspaceId, lastNumber: 1 })
        .onConflictDoUpdate({
          target: handoffCounter.workspaceId,
          set: { lastNumber: sql`${handoffCounter.lastNumber} + 1` },
        })
        .returning({ lastNumber: handoffCounter.lastNumber });
      if (!counter) throw new Error('the handoff counter returned no row');

      const [created] = await tx
        .insert(handoff)
        .values({
          workspaceId: requested.workspaceId,
          number: counter.lastNumber,
          senderId: requested.memberId,
          title: data.title,
          body: data.body,
          message: data.message ?? null,
          project: data.project ?? null,
          replyToId: data.replyToId ?? null,
          issueId: data.issueId ?? null,
          createdAt: now,
          releaseAt: new Date(now.getTime() + UNDO_SEND_SECONDS * 1000),
        })
        .returning();
      if (!created) throw new Error('handoff insert returned no row');
      await tx.insert(handoffRecipient).values(
        recipientIds.map((memberId) => ({
          handoffId: created.id,
          workspaceId: requested.workspaceId,
          memberId,
          statusChangedAt: now,
        })),
      );
      await attachFiles(tx, requested.workspaceId, created.id, files);
      await storeIdempotent(tx, requested, key, 201, { handoffId: created.id });

      const [dto] = await loadHandoffDtos(tx, requested, [created.id]);
      if (!dto) throw new Error('a created handoff could not be read back');
      return { ok: true as const, value: dto };
    });
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}

/**
 * Takes a send back: the sender, while the window is open and nothing has released it. The handoff and its recipient
 * rows are deleted (nothing was ever published), and the id is gone for everybody. Anyone else gets 404, like an id
 * that does not exist; a window that has closed is 409 `already_released`.
 */
export async function undoSend(
  orm: Orm,
  requested: ClientActor,
  handoffId: string,
  opts: Clock & { storage?: FileStorage } = {},
): Promise<HandoffResult<{ id: string }>> {
  if (!isUuid(handoffId)) return refuse('not_found', 404);
  const now = (opts.now ?? (() => new Date()))();
  let queued: HandoffAttachmentRow[] = [];
  try {
    const result = await orm.transaction(async (tx) => {
      // The row lock queues this behind a release in flight: the release wins and this sees `released_at`.
      const [row] = await tx
        .select({
          senderId: handoff.senderId,
          releaseAt: handoff.releaseAt,
          releasedAt: handoff.releasedAt,
        })
        .from(handoff)
        .where(and(eq(handoff.workspaceId, requested.workspaceId), eq(handoff.id, handoffId)))
        .for('update');
      if (!row || row.senderId !== requested.memberId) throw refusal('not_found', 404);
      if (row.releasedAt !== null || row.releaseAt.getTime() <= now.getTime()) {
        throw refusal('already_released', 409);
      }
      // The files are queued for removal first (detached, so the delete does not take their rows with it): the objects
      // go after the commit, and the cleanup job finishes what a storage outage leaves.
      queued = await queueHandoffFiles(tx, requested.workspaceId, handoffId);
      await tx
        .delete(handoff)
        .where(and(eq(handoff.workspaceId, requested.workspaceId), eq(handoff.id, handoffId)));
      return { ok: true as const, value: { id: handoffId } };
    });
    if (opts.storage) {
      for (const row of queued) await finishRemoval(orm, opts.storage, row);
    }
    return result;
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}
