// How many issues wait in the triage queue of each team the caller can work. The sidebar shows the number beside the
// queue. Only teams with triage on count, only teams the caller may act on (a guest has none), and only issues that are
// in a triage-type state and not archived.
import { issue, team, workflowState } from '@torch/shared/db/schema';
import { canTriage } from '@torch/shared/permissions';
import { and, asc, count, eq, inArray, isNull } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';

export type TriageCounts = { counts: { teamId: string; count: number }[] };

export async function triageCounts(orm: Orm, actor: ClientActor): Promise<TriageCounts> {
  if (actor.role === 'guest') return { counts: [] };
  const teams = await orm
    .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
    .from(team)
    .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.triageEnabled, true)))
    .orderBy(asc(team.key));
  const visible = teams.filter((row) => canTriage(actor, row));
  if (visible.length === 0) return { counts: [] };

  const rows = await orm
    .select({ teamId: issue.teamId, waiting: count() })
    .from(issue)
    .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
    .where(
      and(
        eq(issue.workspaceId, actor.workspaceId),
        inArray(
          issue.teamId,
          visible.map((row) => row.id),
        ),
        eq(workflowState.type, 'triage'),
        isNull(issue.archivedAt),
      ),
    )
    .groupBy(issue.teamId);
  const waiting = new Map(rows.map((row) => [row.teamId, row.waiting]));
  return { counts: visible.map((row) => ({ teamId: row.id, count: waiting.get(row.id) ?? 0 })) };
}
