// What the triage tests share: a team with the default workflow and triage on, people with a client, and a new issue
// that lands in the triage state the way a guest's does.
import {
  type ActivityClient,
  type MemberKind,
  team,
  teamMember,
  type WorkflowStateType,
  workflowState,
} from '@torch/shared/db/schema';
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db.ts';
import { createIssue } from '../issues/create-issue.ts';
import { type ClientActor, loadClientActor } from '../permissions/load-actor.ts';
import type { WorkspaceFixture } from '../test/fixtures.ts';

export type Who = keyof WorkspaceFixture['members'];

export async function personOf(
  db: Db,
  f: WorkspaceFixture,
  who: Who,
  client: ActivityClient = 'web',
  kind: MemberKind = 'person',
): Promise<ClientActor> {
  const actor = await loadClientActor(db.orm, f.workspaceId, f.members[who].id, client, kind);
  if (!actor) throw new Error(`no actor for ${who}`);
  return actor;
}

export type TriageTeamOptions = {
  triage?: boolean;
  private?: boolean;
  /** State types the team does not have (a team that lost its canceled state, say). */
  without?: WorkflowStateType[];
  /** Who belongs to the team; by default owner, admin, member and guest. */
  roles?: Who[];
};

/** A team with the default workflow, triage on, and the four layout roles in it. */
export async function triageTeam(
  db: Db,
  f: WorkspaceFixture,
  key: string,
  opts: TriageTeamOptions = {},
) {
  const [created] = await db.orm
    .insert(team)
    .values({
      workspaceId: f.workspaceId,
      key,
      name: `Team ${key}`,
      triageEnabled: opts.triage ?? true,
      private: opts.private ?? false,
    })
    .returning();
  if (!created) throw new Error('team insert returned no row');
  const states = await db.orm
    .insert(workflowState)
    .values(
      defaultWorkflowStates()
        .filter((state) => !opts.without?.includes(state.type))
        .map((state) => ({ workspaceId: f.workspaceId, teamId: created.id, ...state })),
    )
    .returning();
  await db.orm.insert(teamMember).values(
    (opts.roles ?? ['owner', 'admin', 'member', 'guest']).map((who) => ({
      workspaceId: f.workspaceId,
      teamId: created.id,
      memberId: f.members[who].id,
    })),
  );
  const stateId = (type: WorkflowStateType) => {
    const found = states.find((state) => state.type === type);
    if (!found) throw new Error(`no ${type} state`);
    return found.id;
  };
  return { team: created, stateId };
}

/** A new issue in the triage state of `teamId`; made by a guest of the team by default, as the intake does it. */
export async function newTriageIssue(
  db: Db,
  f: WorkspaceFixture,
  teamId: string,
  title = 'Reported from outside',
  by: Who = 'guest',
): Promise<string> {
  const [triage] = await db.orm
    .select({ id: workflowState.id })
    .from(workflowState)
    .where(and(eq(workflowState.teamId, teamId), eq(workflowState.type, 'triage')));
  if (!triage) throw new Error('the team has no triage state');
  const created = await createIssue(db.orm, await personOf(db, f, by), {
    teamId,
    title,
    stateId: triage.id,
  });
  if (!created.ok) throw new Error(`create refused: ${created.error.code}`);
  return created.body.issue.id;
}
