// Where a new issue starts. A team with triage on sends what outsiders create (a guest, or an integrator that posts
// through a service token) to its triage state, so someone who works the queue decides what happens to it. Everybody
// else, and a team without a usable triage state, starts in the backlog as always.
import { member, team, type WorkflowStateType } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Tx } from '../db.ts';

type Candidate = { id: string; type: WorkflowStateType; position: number };

/**
 * The state a new issue gets: the requested one when `requested` is set and open, else the first open triage state for a
 * guest or a service account of a team with triage on, else the first backlog state, else the first unstarted one.
 * `states` are the team's open (not archived) states in workflow order. The team row is already locked by the caller,
 * so the switch read here cannot change under the create. Nothing throws: no triage state is the plain default.
 */
export async function landingState<S extends Candidate>(
  tx: Tx,
  actor: { workspaceId: string; memberId: string; role: string },
  teamId: string,
  states: readonly S[],
  requested?: string,
): Promise<S | undefined> {
  if (requested) return states.find((candidate) => candidate.id === requested);
  if (await landsInTriage(tx, actor, teamId)) {
    const triage = states.find((candidate) => candidate.type === 'triage');
    if (triage) return triage;
  }
  return (
    states.find((candidate) => candidate.type === 'backlog') ??
    states.find((candidate) => candidate.type === 'unstarted')
  );
}

async function landsInTriage(
  tx: Tx,
  actor: { workspaceId: string; memberId: string; role: string },
  teamId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ enabled: team.triageEnabled, kind: member.kind })
    .from(team)
    .innerJoin(member, and(eq(member.workspaceId, team.workspaceId), eq(member.id, actor.memberId)))
    .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.id, teamId)));
  return Boolean(row?.enabled && (actor.role === 'guest' || row.kind === 'service'));
}
