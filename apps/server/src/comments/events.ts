// The outbox events of a comment (spec section 11): `comment.created` and `comment.edited`, version 1. They carry ids and
// the issue identifier, never the text: a consumer reads the comment itself, where the permission check applies.
// Neither is in the integrator feed (`V1_EVENT_TYPES`): comments are not part of v1.
import { type CommentRow, event, issue, team } from '@torch/shared/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import { type ClientActor, clientNameOf } from '../permissions/load-actor.ts';

const EVENT_VERSION = 1;

/** The identifier (`KEY-number`) of the issue a comment belongs to. */
async function identifierOf(tx: Tx, c: Pick<CommentRow, 'workspaceId' | 'issueId'>, who: string) {
  const [subject] = await tx
    .select({ number: issue.number, key: team.key })
    .from(issue)
    .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
    .where(and(eq(issue.workspaceId, c.workspaceId), eq(issue.id, c.issueId)));
  if (!subject) throw new Error(`${who}: issue not found in the comment workspace`);
  return `${subject.key}-${subject.number}`;
}

/** Writes `comment.created` inside the transaction that inserted the comment: a rollback takes it away. */
export async function recordCommentCreated(
  tx: Tx,
  actor: ClientActor,
  created: CommentRow,
): Promise<void> {
  const identifier = await identifierOf(tx, created, 'recordCommentCreated');
  await tx.insert(event).values({
    workspaceId: created.workspaceId,
    teamId: created.teamId,
    type: 'comment.created',
    version: EVENT_VERSION,
    occurredAt: sql`clock_timestamp()`,
    actorId: actor.memberId,
    client: actor.client,
    clientName: clientNameOf(actor),
    subjectType: 'comment',
    subjectId: created.id,
    data: {
      issueId: created.issueId,
      identifier,
      commentId: created.id,
      parentId: created.parentId,
    },
  });
}

/**
 * Writes `comment.edited` inside the transaction that changed the text, and only when the text changed. Ids and the issue
 * identifier only, never the text (old or new): whoever consumes it reads the current comment.
 */
export async function recordCommentEdited(
  tx: Tx,
  actor: ClientActor,
  edited: CommentRow,
): Promise<void> {
  const identifier = await identifierOf(tx, edited, 'recordCommentEdited');
  await tx.insert(event).values({
    workspaceId: edited.workspaceId,
    teamId: edited.teamId,
    type: 'comment.edited',
    version: EVENT_VERSION,
    occurredAt: sql`clock_timestamp()`,
    actorId: actor.memberId,
    client: actor.client,
    clientName: clientNameOf(actor),
    subjectType: 'comment',
    subjectId: edited.id,
    data: { issueId: edited.issueId, identifier, commentId: edited.id },
  });
}
