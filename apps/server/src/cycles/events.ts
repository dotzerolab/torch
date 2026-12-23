// The outbox events of a cycle (spec section 11): `cycle.started` and `cycle.completed`, version 1, written by the
// scheduler (or by completing a cycle early) in the transaction that changed the cycle, so a rollback takes them away.
// They carry the number, the name, the team key and counts, never an issue title or any text. Neither type is in the
// integrator feed (`V1_EVENT_TYPES`) and neither has a notification kind: nobody is told about a cycle by this event.
import { type CycleRow, event } from '@torch/shared/db/schema';
import { sql } from 'drizzle-orm';
import type { Tx } from '../db.ts';

const EVENT_VERSION = 1;

export type CycleEventRef = Pick<
  CycleRow,
  'id' | 'workspaceId' | 'teamId' | 'number' | 'name' | 'startsAt' | 'endsAt'
>;

export type CycleCompletedData = {
  teamKey: string;
  /** Issues of the cycle that were completed when it closed. */
  completedCount: number;
  /** Issues that moved on to the next cycle. */
  rolledOverCount: number;
  /** Issues in the cycle at the end, not counting archived ones. */
  scopeCount: number;
};

export async function recordCycleEvent(
  tx: Tx,
  kind: 'started',
  cycle: CycleEventRef,
  data: { teamKey: string },
): Promise<void>;
export async function recordCycleEvent(
  tx: Tx,
  kind: 'completed',
  cycle: CycleEventRef,
  data: CycleCompletedData,
): Promise<void>;
export async function recordCycleEvent(
  tx: Tx,
  kind: 'started' | 'completed',
  cycle: CycleEventRef,
  data: { teamKey: string } | CycleCompletedData,
): Promise<void> {
  const common = { number: cycle.number, name: cycle.name, teamKey: data.teamKey };
  const body =
    kind === 'started'
      ? {
          ...common,
          startsAt: cycle.startsAt.toISOString(),
          endsAt: cycle.endsAt.toISOString(),
        }
      : {
          ...common,
          completedCount: (data as CycleCompletedData).completedCount,
          rolledOverCount: (data as CycleCompletedData).rolledOverCount,
          scopeCount: (data as CycleCompletedData).scopeCount,
        };
  await tx.insert(event).values({
    workspaceId: cycle.workspaceId,
    teamId: cycle.teamId,
    type: `cycle.${kind}`,
    version: EVENT_VERSION,
    // Write time, not transaction start, as every other event.
    occurredAt: sql`clock_timestamp()`,
    actorId: null,
    client: 'system',
    clientName: null,
    subjectType: 'cycle',
    subjectId: cycle.id,
    data: body,
  });
}
