// The cycle, the project and the milestone an issue may carry: what each id must be before it is written. Shared by the
// create and the update call. A refusal never says more than "this id cannot be used": a project the actor cannot see
// answers exactly like one that does not exist.
//
// Lock order of a writer: the issue row (or, for a create, the team row) first, then the cycle row and the project row
// `FOR SHARE`. A scheduler that closes a cycle takes the cycle row exclusively, so an assignment either commits before
// the close or waits for it and then sees the cycle closed.
import {
  type CycleRow,
  cycle,
  type ProjectMilestoneRow,
  type ProjectRow,
  project,
  projectMilestone,
  projectTeam,
  team,
} from '@torch/shared/db/schema';
import { canSeeProject, type TeamAccess } from '@torch/shared/permissions';
import { and, eq } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import type { IssueApiError } from './errors.ts';

export type PlanningFailure = { ok: false } & IssueApiError;
export type Usable<Row> = { ok: true; row: Row } | PlanningFailure;

const fail = (
  code: IssueApiError['code'],
  status: IssueApiError['status'],
  extra: Pick<IssueApiError, 'message' | 'details'> = {},
): PlanningFailure => ({ ok: false, code, status, ...extra });

const invalidReference = (field: string): PlanningFailure =>
  fail('invalid_reference', 422, {
    message: `${field} refers to something that does not exist or cannot be used here.`,
    details: { field },
  });

/**
 * A cycle of the issue's own team that is not completed. Takes the cycle row `FOR SHARE`. A cycle of another team and an
 * id that exists nowhere are the same answer (422 `invalid_reference`); a completed cycle is 409 `cycle_closed`.
 */
export async function usableCycle(
  tx: Tx,
  actor: Pick<ClientActor, 'workspaceId'>,
  issueTeamId: string,
  cycleId: string,
): Promise<Usable<CycleRow>> {
  const [row] = await tx
    .select()
    .from(cycle)
    .where(
      and(
        eq(cycle.workspaceId, actor.workspaceId),
        eq(cycle.teamId, issueTeamId),
        eq(cycle.id, cycleId),
      ),
    )
    .for('share');
  if (!row) return invalidReference('cycleId');
  if (row.completedAt) {
    return fail('cycle_closed', 409, { details: { field: 'cycleId' } });
  }
  return { ok: true, row };
}

/**
 * A project the actor sees (through at least one of its teams), that lists the issue's team and is not archived. Takes the
 * project row `FOR SHARE`, so a project that is being archived, or that loses a team, either finishes first or waits.
 * A project the actor cannot see and one that does not exist are the same answer (422 `invalid_reference`); one the
 * actor sees but that cannot take this issue is 422 `project_not_available`.
 */
export async function usableProject(
  tx: Tx,
  actor: ClientActor,
  issueTeamId: string,
  projectId: string,
): Promise<Usable<ProjectRow>> {
  const [row] = await tx
    .select()
    .from(project)
    .where(and(eq(project.workspaceId, actor.workspaceId), eq(project.id, projectId)))
    .for('share');
  if (!row) return invalidReference('projectId');
  const teams: TeamAccess[] = await tx
    .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
    .from(projectTeam)
    .innerJoin(
      team,
      and(eq(team.workspaceId, projectTeam.workspaceId), eq(team.id, projectTeam.teamId)),
    )
    .where(and(eq(projectTeam.workspaceId, actor.workspaceId), eq(projectTeam.projectId, row.id)));
  if (!canSeeProject(actor, teams)) return invalidReference('projectId');
  if (row.archivedAt || !teams.some((access) => access.id === issueTeamId)) {
    return fail('project_not_available', 422, {
      message: 'This project cannot take issues of this team.',
      details: { field: 'projectId' },
    });
  }
  return { ok: true, row };
}

/** A milestone of exactly this project; any other id (another project's, a missing one) is 422 `milestone_mismatch`. */
export async function usableMilestone(
  tx: Tx,
  actor: Pick<ClientActor, 'workspaceId'>,
  projectId: string,
  milestoneId: string,
): Promise<Usable<ProjectMilestoneRow>> {
  const [row] = await tx
    .select()
    .from(projectMilestone)
    .where(
      and(
        eq(projectMilestone.workspaceId, actor.workspaceId),
        eq(projectMilestone.projectId, projectId),
        eq(projectMilestone.id, milestoneId),
      ),
    );
  if (!row) return fail('milestone_mismatch', 422, { details: { field: 'projectMilestoneId' } });
  return { ok: true, row };
}

/** The three fields of a request, as they arrive (`undefined` = not mentioned, `null` = clear). */
export type PlanningInput = {
  cycleId?: string | null;
  projectId?: string | null;
  projectMilestoneId?: string | null;
};
/** What the issue has now (all null for a create). */
export type PlanningState = {
  teamId: string;
  cycleId: string | null;
  projectId: string | null;
  projectMilestoneId: string | null;
};

/**
 * The columns to write for a request, or the refusal. Only a CHANGE is checked: an issue that sits in a completed cycle,
 * or in a project that has since been archived, keeps editing; leaving a cycle or a project is always allowed. Changing
 * the project clears the milestone unless the request names a milestone of the new project; a milestone is always
 * checked against the project the issue will have after the call.
 */
export async function resolvePlanning(
  tx: Tx,
  actor: ClientActor,
  current: PlanningState,
  input: PlanningInput,
): Promise<{ ok: true; set: PlanningInput } | PlanningFailure> {
  const set: PlanningInput = {};

  if (input.cycleId !== undefined && input.cycleId !== current.cycleId) {
    if (input.cycleId !== null) {
      const usable = await usableCycle(tx, actor, current.teamId, input.cycleId);
      if (!usable.ok) return usable;
    }
    set.cycleId = input.cycleId;
  }

  const projectChanged = input.projectId !== undefined && input.projectId !== current.projectId;
  if (projectChanged && input.projectId !== undefined) {
    if (input.projectId !== null) {
      const usable = await usableProject(tx, actor, current.teamId, input.projectId);
      if (!usable.ok) return usable;
    }
    set.projectId = input.projectId;
    if (current.projectMilestoneId !== null) set.projectMilestoneId = null;
  }

  if (input.projectMilestoneId !== undefined) {
    if (input.projectMilestoneId === null) {
      if (current.projectMilestoneId !== null) set.projectMilestoneId = null;
    } else if (projectChanged || input.projectMilestoneId !== current.projectMilestoneId) {
      const projectAfter = projectChanged ? (input.projectId ?? null) : current.projectId;
      if (projectAfter === null) {
        return fail('milestone_mismatch', 422, { details: { field: 'projectMilestoneId' } });
      }
      const usable = await usableMilestone(tx, actor, projectAfter, input.projectMilestoneId);
      if (!usable.ok) return usable;
      set.projectMilestoneId = input.projectMilestoneId;
    }
  }
  return { ok: true, set };
}
