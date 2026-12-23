// The outbox events of handoffs (spec §11). They carry ids and numbers, never a title, a body, a message or a file
// name: a consumer reads the handoff over REST, where the permission check applies. Their `team_id` is null, so the feed
// reader (which matches `team_id` against the teams a caller sees) never returns them, and none of their types is in the
// integrator whitelist: both are tested, neither is trusted. An event is written in the transaction of the change it
// records, at read committed, so a rollback takes it away and it is numbered at commit like every other.
import { type ActivityClient, event, type HandoffStatus } from '@torch/shared/db/schema';
import { sql } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import { clientNameOf } from '../permissions/load-actor.ts';

const EVENT_VERSION = 1;

export type HandoffEventInput =
  | { type: 'handoff.sent'; handoffId: string; number: number; recipientIds: readonly string[] }
  | {
      type: 'handoff.recipient_status_changed';
      handoffId: string;
      recipientId: string;
      from: HandoffStatus;
      to: HandoffStatus;
    }
  | { type: 'handoff.nudged'; handoffId: string; recipientId: string; nudgeCount: number }
  | { type: 'handoff.canceled'; handoffId: string }
  | { type: 'handoff.closed_for'; handoffId: string; recipientIds: readonly string[] };

/** Who did it: a person with the client they used, or nobody (the system). `workspaceId` is the actor's workspace. */
export type HandoffEventActor = {
  workspaceId: string;
  memberId: string;
  client: ActivityClient;
  /** The name of the connected client behind `client = 'mcp'`. */
  clientName?: string;
};

/** Writes one event for a handoff in the caller's transaction. */
export async function recordHandoffEvent(
  tx: Tx,
  actor: HandoffEventActor,
  e: HandoffEventInput,
): Promise<void> {
  const { type, ...data } = e;
  await tx.insert(event).values({
    workspaceId: actor.workspaceId,
    teamId: null,
    type,
    version: EVENT_VERSION,
    occurredAt: sql`clock_timestamp()`,
    actorId: actor.memberId,
    client: actor.client,
    clientName: clientNameOf(actor),
    subjectType: 'handoff',
    subjectId: e.handoffId,
    data: data as Record<string, unknown>,
  });
}
