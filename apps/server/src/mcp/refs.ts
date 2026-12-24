// References a tool argument may use instead of an id (`ENG`, `ENG-12`, `me`, `H-12`), turned into ids. Every function
// answers an id or null, and null is the one answer for "there is no such thing" and "you may not see it": a tool built
// on these cannot be used to learn what exists. They look things up inside the actor's workspace only, and ask the same
// permission rules as the app; the service a tool calls next checks again.
import { cycle, handoff, member, team, teamMember, workflowState } from '@torch/shared/db/schema';
import {
  canSeeCycle,
  canSeeMember,
  canSeeMemberEmail,
  canSeeTeam,
} from '@torch/shared/permissions';
import { and, eq, isNull, type SQL, sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { readableHandoff } from '../handoffs/query.ts';
import { getIssue } from '../issues/get-issue.ts';
import { listLabels } from '../labels/service.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { getProject } from '../projects/service.ts';
import { isUuid } from '../util/uuid.ts';

const TEAM_KEY = /^[A-Za-z][A-Za-z0-9]{0,6}$/;
const HANDOFF_REF = /^H-([1-9][0-9]{0,8})$/i;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
// The profile rule of a handle (shared/mentions.ts): a dot ends it, so no email matches.
const HANDLE = /^@?([a-z0-9][a-z0-9_-]{1,31})$/i;

/** A team, by key (any case) or id, that the actor can see. */
export async function resolveTeamRef(
  orm: Orm,
  actor: ClientActor,
  ref: string,
): Promise<string | null> {
  const byId = isUuid(ref);
  if (!byId && !TEAM_KEY.test(ref)) return null;
  const [row] = await orm
    .select({ id: team.id, private: team.private })
    .from(team)
    .where(
      and(
        eq(team.workspaceId, actor.workspaceId),
        byId ? eq(team.id, ref.toLowerCase()) : eq(team.key, ref.toUpperCase()),
      ),
    )
    .limit(1);
  if (!row) return null;
  return canSeeTeam(actor, { id: row.id, workspaceId: actor.workspaceId, private: row.private })
    ? row.id
    : null;
}

/** An issue, by `KEY-123` or id, through the same read as the app (`getIssue`). */
export async function resolveIssueRef(
  orm: Orm,
  actor: ClientActor,
  ref: string,
): Promise<string | null> {
  const found = await getIssue(orm, actor, ref);
  return found.ok ? found.value.id : null;
}

/**
 * A person: `me`, an id, an `@handle` (or a bare handle), or an email, among the people of the workspace the actor can
 * see (a guest sees themselves and the people of their teams). A service account is never a person here. A handle is
 * what the workspace shows next to a name, so anybody may use it; an email is administrative data: only an owner or
 * admin may look somebody up by it.
 */
export async function resolveMemberRef(
  orm: Orm,
  actor: ClientActor,
  ref: string,
): Promise<string | null> {
  const text = ref.trim();
  if (text.toLowerCase() === 'me') return actor.memberId;
  let which: SQL;
  if (isUuid(text)) which = eq(member.id, text.toLowerCase());
  else if (EMAIL.test(text)) {
    if (!canSeeMemberEmail(actor)) return null;
    which = eq(member.email, text.toLowerCase());
  } else {
    const handle = HANDLE.exec(text)?.[1];
    if (!handle) return null;
    which = eq(member.handle, handle.toLowerCase());
  }

  const [row] = await orm
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.kind, 'person'), which))
    .limit(1);
  if (!row) return null;
  const teams = await orm
    .select({ teamId: teamMember.teamId })
    .from(teamMember)
    .where(and(eq(teamMember.workspaceId, actor.workspaceId), eq(teamMember.memberId, row.id)));
  const visible = canSeeMember(actor, {
    id: row.id,
    workspaceId: actor.workspaceId,
    teamIds: new Set(teams.map((entry) => entry.teamId)),
  });
  return visible ? row.id : null;
}

/** A project, by id, through the same read as the app (`getProject`: one of its teams must be visible). */
export async function resolveProjectRef(
  orm: Orm,
  actor: ClientActor,
  ref: string,
): Promise<string | null> {
  if (!isUuid(ref)) return null;
  const found = await getProject(orm, actor, ref.toLowerCase());
  return found.ok ? found.value.id : null;
}

/** A cycle, by id, when its team is visible. */
export async function resolveCycleRef(
  orm: Orm,
  actor: ClientActor,
  ref: string,
): Promise<string | null> {
  if (!isUuid(ref)) return null;
  const [row] = await orm
    .select({ id: cycle.id, teamId: cycle.teamId, private: team.private })
    .from(cycle)
    .innerJoin(team, and(eq(team.workspaceId, cycle.workspaceId), eq(team.id, cycle.teamId)))
    .where(and(eq(cycle.workspaceId, actor.workspaceId), eq(cycle.id, ref.toLowerCase())))
    .limit(1);
  if (!row) return null;
  const access = { id: row.teamId, workspaceId: actor.workspaceId, private: row.private };
  return canSeeCycle(actor, access) ? row.id : null;
}

/** A handoff, by `H-12` or id, that the actor is a party to (never an owner or admin who is not: `readableHandoff`). */
export async function resolveHandoffRef(
  orm: Orm,
  actor: ClientActor,
  ref: string,
): Promise<string | null> {
  let id: string | null = null;
  const numbered = HANDOFF_REF.exec(ref.trim());
  if (numbered) {
    const [row] = await orm
      .select({ id: handoff.id })
      .from(handoff)
      .where(
        and(eq(handoff.workspaceId, actor.workspaceId), eq(handoff.number, Number(numbered[1]))),
      )
      .limit(1);
    id = row?.id ?? null;
  } else if (isUuid(ref.trim())) {
    id = ref.trim().toLowerCase();
  }
  if (id === null) return null;
  return (await readableHandoff(orm, actor, id)) ? id : null;
}

/**
 * A workflow state of the team: by id (it must belong to the team) or by name (any case, not archived). Null for
 * anything else, so a state of another team cannot be used by naming its id.
 */
export async function resolveStateRef(
  orm: Orm,
  actor: ClientActor,
  teamId: string,
  ref: string,
): Promise<string | null> {
  const text = ref.trim();
  if (text === '') return null;
  const [row] = await orm
    .select({ id: workflowState.id })
    .from(workflowState)
    .where(
      and(
        eq(workflowState.workspaceId, actor.workspaceId),
        eq(workflowState.teamId, teamId),
        isNull(workflowState.archivedAt),
        isUuid(text)
          ? eq(workflowState.id, text.toLowerCase())
          : sql`lower(${workflowState.name}) = ${text.toLowerCase()}`,
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * Labels a team's issue may carry (those of the workspace and of the team), by id or by name (any case). Null when any
 * of them does not resolve; names that match two labels resolve to the one of the team.
 */
export async function resolveLabelRefs(
  orm: Orm,
  actor: ClientActor,
  teamId: string,
  refs: readonly string[],
): Promise<string[] | null> {
  if (refs.length === 0) return [];
  const usable = await listLabels(orm, actor, { teamId });
  if (!usable.ok) return null;
  const ids: string[] = [];
  for (const raw of refs) {
    const text = raw.trim().toLowerCase();
    const matches = usable.value.filter(
      (entry) => !entry.isGroup && (entry.id === text || entry.name.toLowerCase() === text),
    );
    const chosen = matches.find((entry) => entry.teamId === teamId) ?? matches[0];
    if (!chosen) return null;
    ids.push(chosen.id);
  }
  return [...new Set(ids)];
}
