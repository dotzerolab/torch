// Where a new issue starts. A team with triage on sends what outsiders create (a guest, or an integrator that posts
// through a service token) to its triage state, so someone who works the queue decides what happens to it. Everybody
// else, and a team without a usable triage state, starts in the backlog as always. A guest of such a team is locked in:
// the state they ask for on create is ignored, and `guestLockedInTriage` is what the update checks before it lets one
// move an issue out of a triage state. A service account may ask for any state, and members, admins and owners are free.
import { member, team, type WorkflowStateType } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Tx } from '../db.ts';

type Candidate = { id: string; type: WorkflowStateType; position: number };

/**
 * The state a new issue gets: the requested one when `requested` is set and open (never for a guest of a team with
 * triage on: their request is ignored, with no error), else the first open triage state for a guest or a service account
 * of a team with triage on, else the first backlog state, else the first unstarted one.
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
  const outsider = await triageOutsider(tx, actor, teamId);
  if (requested && outsider !== 'guest') {
    return states.find((candidate) => candidate.id === requested);
  }
  if (outsider) {
    const triage = states.find((candidate) => candidate.type === 'triage');
    if (triage) return triage;
  }
  return (
    states.find((candidate) => candidate.type === 'backlog') ??
    states.find((candidate) => candidate.type === 'unstarted')
  );
}

/**
 * Is this actor a guest of a team with triage on? Such a guest cannot move an issue out of a triage state (403
 * `triage_locked`). A service account is never locked, whatever role it has; with triage off nobody is.
 */
export async function guestLockedInTriage(
  tx: Tx,
  actor: { workspaceId: string; memberId: string; role: string },
  teamId: string,
): Promise<boolean> {
  return (await triageOutsider(tx, actor, teamId)) === 'guest';
}

/** `guest` or `service` for an outsider of a team with triage on, `null` for everybody else (or with triage off). */
async function triageOutsider(
  tx: Tx,
  actor: { workspaceId: string; memberId: string; role: string },
  teamId: string,
): Promise<'guest' | 'service' | null> {
  const [row] = await tx
    .select({ enabled: team.triageEnabled, kind: member.kind })
    .from(team)
    .innerJoin(member, and(eq(member.workspaceId, team.workspaceId), eq(member.id, actor.memberId)))
    .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.id, teamId)));
  if (!row?.enabled) return null;
  if (row.kind === 'service') return 'service';
  return actor.role === 'guest' ? 'guest' : null;
}
