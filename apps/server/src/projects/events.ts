// The outbox events of a project (spec section 11), version 1: `project.created`, `project.updated`, `project.status_changed`
// and `project.update_posted`. Each is written inside the transaction that made the change, so a rollback takes it away.
//
// What they carry: ids, the keys that changed, and the before and after of the few fields that are ids, enums or dates
// (status, lead, start and target date, health). Never text somebody wrote: not the content, the summary or the name of a
// project, not a milestone, not the body of an update. They have no team (a project spans several, and a reader's right
// to see one is decided when it is read), so the API reader, which lists events by visible team, never returns them;
// none is part of `/api/v1` (`V1_EVENT_TYPES`) and none has a notification kind, so nothing is sent for them yet.
import { event } from '@torch/shared/db/schema';
import { sql } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import { type ClientActor, clientNameOf } from '../permissions/load-actor.ts';

const EVENT_VERSION = 1;

export type ProjectEventType =
  | 'project.created'
  | 'project.updated'
  | 'project.status_changed'
  | 'project.update_posted';

/** The fields whose before and after an event states; every other changed field is named and nothing more. */
const VALUE_FIELDS = new Set(['status', 'leadId', 'startDate', 'targetDate', 'health', 'archived']);

type Scalar = string | boolean | null;
export type FieldChange = { from: Scalar; to: Scalar };

/** The low-level write: one event of a project, with no team. */
export async function recordProjectEvent(
  tx: Tx,
  actor: ClientActor,
  type: ProjectEventType,
  projectId: string,
  data: Record<string, unknown>,
): Promise<void> {
  await tx.insert(event).values({
    workspaceId: actor.workspaceId,
    teamId: null,
    type,
    version: EVENT_VERSION,
    occurredAt: sql`clock_timestamp()`,
    actorId: actor.memberId,
    client: actor.client,
    clientName: clientNameOf(actor),
    subjectType: 'project',
    subjectId: projectId,
    data: { projectId, ...data },
  });
}

export const recordProjectCreated = (
  tx: Tx,
  actor: ClientActor,
  created: { id: string; status: string },
) => recordProjectEvent(tx, actor, 'project.created', created.id, { status: created.status });

/**
 * `project.updated` for the keys that changed (sorted). A key outside the value fields is listed and has no entry in
 * `changes`. Does nothing when nothing changed.
 */
export async function recordProjectChanged(
  tx: Tx,
  actor: ClientActor,
  projectId: string,
  changes: Record<string, FieldChange>,
): Promise<void> {
  const changed = Object.keys(changes).sort();
  if (changed.length === 0) return;
  await recordProjectEvent(tx, actor, 'project.updated', projectId, {
    changed,
    changes: Object.fromEntries(
      changed.filter((key) => VALUE_FIELDS.has(key)).map((key) => [key, changes[key]]),
    ),
  });
}

/** A key that changed whose before and after are not part of the event. */
export const KEY_ONLY: FieldChange = { from: null, to: null };

export const recordProjectStatusChanged = (
  tx: Tx,
  actor: ClientActor,
  projectId: string,
  from: string,
  to: string,
) => recordProjectEvent(tx, actor, 'project.status_changed', projectId, { from, to });

export const recordProjectUpdatePosted = (
  tx: Tx,
  actor: ClientActor,
  projectId: string,
  posted: { updateId: string; health: string },
) =>
  recordProjectEvent(tx, actor, 'project.update_posted', projectId, {
    updateId: posted.updateId,
    health: posted.health,
  });
