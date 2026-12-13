// The actions on the issues of a triage queue (accept, decline, mark as a duplicate). Each is ONE transaction: the issue
// row is locked, the actor is read again, and the issue must be in a triage-type state right now (409 `not_in_triage`
// for one that is not, which is also what the second of two people who act at once gets). The change itself is made by the
// ordinary issue services, so history, events and notifications are exactly those of an edit, with the person and the
// client that made it: a state change through `updateIssue`, a comment through `createComment`, a relation through
// `addRelation`. For a duplicate the relation comes first and the state second; everything runs in the one transaction,
// so a failure of the second step takes the relation back too and a retry starts clean. A relation left by an earlier
// run (`relation_exists`) is not an error: the retry finishes the state change.
import { workflowState } from '@torch/shared/db/schema';
import { canTriage } from '@torch/shared/permissions';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { createComment } from '../comments/service.ts';
import type { Orm, Tx } from '../db.ts';
import { IssueRefusal } from '../issues/errors.ts';
import { type IdempotencyOptions, idempotentChange } from '../issues/idempotency.ts';
import { addRelation } from '../issues/relations.ts';
import { type Failure, lockEditableIssue, refuse, updateIssue } from '../issues/update-issue.ts';
import { requestHashOf } from '../mutations/idempotency.ts';
import { currentTxid } from '../mutations/txid.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import {
  type AcceptInput,
  acceptInput,
  type DeclineInput,
  type DuplicateInput,
  declineInput,
  duplicateInput,
} from './inputs.ts';

/** `replayed` is set when the answer is the stored one of an earlier request with the same `Idempotency-Key`. */
export type TriageResult = { ok: true; txid: number; replayed?: true } | Failure;

type OpenState = { id: string; type: (typeof workflowState.$inferSelect)['type'] };

type Context = {
  /** The transaction, as the handle the issue services take: they nest in it as savepoints. */
  orm: Orm;
  actor: ClientActor;
  issueId: string;
  /** The open states of the issue's team, in workflow order. */
  states: OpenState[];
};

/** A refusal found inside a step: thrown, so the whole transaction rolls back. */
const abort = (failure: Failure): never => {
  const { ok: _ok, ...error } = failure;
  throw new IssueRefusal(error);
};

const firstOfType = (states: OpenState[], ...types: OpenState['type'][]) => {
  for (const type of types) {
    const found = states.find((state) => state.type === type);
    if (found) return found;
  }
  return undefined;
};

export function acceptIssue(
  orm: Orm,
  requested: ClientActor,
  issueId: string,
  input: AcceptInput,
  opts: IdempotencyOptions = {},
): Promise<TriageResult> {
  const parsed = acceptInput.safeParse(input);
  if (!parsed.success) return Promise.resolve(refuse('invalid_input', 400));
  const data = parsed.data;
  return inTriage(
    orm,
    requested,
    issueId,
    { op: 'triage.accept', stateId: data.stateId ?? null, assigneeId: data.assigneeId ?? null },
    opts,
    async ({ orm: txOrm, actor, states }) => {
      let target: OpenState | undefined;
      if (data.stateId) {
        target = states.find((state) => state.id === data.stateId);
        if (!target || target.type === 'triage') {
          return refuse('invalid_state', 400, {
            message: 'Choose a state of the team that is not a triage state.',
          });
        }
      } else {
        target = firstOfType(states, 'unstarted', 'backlog');
        if (!target) return refuse('no_target_state', 409);
      }
      const moved = await updateIssue(txOrm, actor, issueId, {
        stateId: target.id,
        ...(data.assigneeId ? { assigneeId: data.assigneeId } : {}),
      });
      return moved.ok ? null : moved;
    },
  );
}

export function declineIssue(
  orm: Orm,
  requested: ClientActor,
  issueId: string,
  input: DeclineInput,
  opts: IdempotencyOptions = {},
): Promise<TriageResult> {
  const parsed = declineInput.safeParse(input);
  if (!parsed.success) return Promise.resolve(refuse('invalid_input', 400));
  const data = parsed.data;
  return inTriage(
    orm,
    requested,
    issueId,
    { op: 'triage.decline', comment: data.comment ?? null },
    opts,
    async ({ orm: txOrm, actor, states }) => {
      const canceled = firstOfType(states, 'canceled');
      if (!canceled) return refuse('no_target_state', 409);
      if (data.comment) {
        const written = await createComment(txOrm, actor, issueId, { body: data.comment });
        if (!written.ok) return written;
      }
      const moved = await updateIssue(txOrm, actor, issueId, { stateId: canceled.id });
      return moved.ok ? null : moved;
    },
  );
}

export function markDuplicate(
  orm: Orm,
  requested: ClientActor,
  issueId: string,
  input: DuplicateInput,
  opts: IdempotencyOptions = {},
): Promise<TriageResult> {
  const parsed = duplicateInput.safeParse(input);
  if (!parsed.success) return Promise.resolve(refuse('invalid_input', 400));
  const data = parsed.data;
  return inTriage(
    orm,
    requested,
    issueId,
    { op: 'triage.duplicate', duplicateOfIssueId: data.duplicateOfIssueId },
    opts,
    async ({ orm: txOrm, actor, states }) => {
      if (data.duplicateOfIssueId === issueId.toLowerCase()) {
        return refuse('invalid_reference', 422, {
          message:
            'duplicateOfIssueId refers to something that does not exist or cannot be used here.',
          details: { field: 'duplicateOfIssueId' },
        });
      }
      // The target is known before anything is written.
      const canceled = firstOfType(states, 'canceled');
      if (!canceled) return refuse('no_target_state', 409);
      // First the relation, then the state. A relation that is already there (an earlier try) is what we want.
      const related = await addRelation(txOrm, actor, issueId, {
        relatedIssueId: data.duplicateOfIssueId,
        type: 'duplicate',
      });
      if (!related.ok && related.code !== 'relation_exists') return related;
      const moved = await updateIssue(txOrm, actor, issueId, { stateId: canceled.id });
      return moved.ok ? null : moved;
    },
  );
}

/**
 * The frame of every action: the key, the lock, who may, the archived and in-triage checks, then `step`, which makes the
 * change and answers a refusal (or null). A refusal from a step rolls the transaction back.
 */
async function inTriage(
  orm: Orm,
  requested: ClientActor,
  issueId: string,
  request: Record<string, unknown>,
  opts: IdempotencyOptions,
  step: (context: Context) => Promise<Failure | null>,
): Promise<TriageResult> {
  if (!isUuid(issueId)) return refuse('not_found', 404);
  try {
    return await idempotentChange<{ ok: true; txid: number }>(
      orm,
      requested,
      opts,
      requestHashOf({ ...request, issueId: issueId.toLowerCase() }),
      // A replay answers the first result only to somebody who may still work this queue.
      async (tx) => {
        const locked = await lockEditableIssue(tx, requested, issueId, 'see');
        if (!locked.ok) return locked.refusal;
        return canTriage(locked.actor, locked.access) ? null : refuse('forbidden', 403);
      },
      async (tx) => {
        const locked = await lockEditableIssue(tx, requested, issueId, 'see');
        if (!locked.ok) return locked.refusal;
        const { actor, access, row } = locked;
        if (!canTriage(actor, access)) return refuse('forbidden', 403);
        if (row.archivedAt) return refuse('issue_archived', 409);
        if ((await stateTypeOf(tx, row.stateId)) !== 'triage') return refuse('not_in_triage', 409);

        const states = await openStates(tx, actor.workspaceId, row.teamId);
        // The services below take an `Orm` and open a transaction of their own: on this handle that is a savepoint.
        const failure = await step({
          orm: tx as unknown as Orm,
          actor,
          issueId,
          states,
        });
        if (failure) abort(failure);
        return { ok: true as const, txid: await currentTxid(tx) };
      },
    );
  } catch (error) {
    if (error instanceof IssueRefusal) return { ok: false, ...error.error };
    throw error;
  }
}

async function stateTypeOf(tx: Tx, stateId: string) {
  const [row] = await tx
    .select({ type: workflowState.type })
    .from(workflowState)
    .where(eq(workflowState.id, stateId));
  return row?.type;
}

async function openStates(tx: Tx, workspaceId: string, teamId: string): Promise<OpenState[]> {
  return tx
    .select({ id: workflowState.id, type: workflowState.type })
    .from(workflowState)
    .where(
      and(
        eq(workflowState.workspaceId, workspaceId),
        eq(workflowState.teamId, teamId),
        isNull(workflowState.archivedAt),
      ),
    )
    .orderBy(asc(workflowState.position));
}
