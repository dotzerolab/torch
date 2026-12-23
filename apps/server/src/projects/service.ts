// Projects (spec section 6): one function per write, shared by REST today and by MCP and the public API later; the HTTP
// routes are thin wrappers. Every write is ONE transaction: the project row is locked first (so a team removal and an
// issue that is being assigned to the project never pass each other), the actor is re-read as the database says now,
// the change, and the transaction id for the client. A refusal is thrown inside, so the rollback takes everything with it.
//
// Who sees what: a project is seen through the teams the person sees (`visible.ts`); one they do not see answers 404,
// never 403, exactly like an id that does not exist. 403 is for a person who sees the project but may not change it:
// a guest, or a person who does not see every team of it (they read it through the teams they have).
import {
  member,
  project,
  projectMember,
  projectTeam,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import {
  type Actor,
  canAddTeamToProject,
  canCreateProject,
  canEditProject,
  canSeeProject,
  canSeeTeam,
  type TeamAccess,
} from '@torch/shared/permissions';
import {
  type ProjectCreateInput,
  type ProjectUpdateInput,
  projectCreateInput,
  projectMembersInput,
  projectUpdateInput,
} from '@torch/shared/planning/projects';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { type IssueApiError, IssueRefusal, invalidReference, refusal } from '../issues/errors.ts';
import type { ChangeResult } from '../issues/join-changes.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { claimIdempotency, requestHashOf, storeIdempotent } from '../mutations/idempotency.ts';
import { currentTxid } from '../mutations/txid.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { type ClientActor, withClientOf } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import type { ProjectDto } from './dto.ts';
import {
  type FieldChange,
  KEY_ONLY,
  recordProjectChanged,
  recordProjectCreated,
  recordProjectStatusChanged,
} from './events.ts';
import {
  loadVisibleProject,
  type ProjectAccess,
  type ProjectQuery,
  readProject,
  readProjectPage,
} from './visible.ts';

export type ProjectResult<T> = ChangeResult<T>;
/** A read: the value, or the refusal. There is no transaction id to wait for. */
export type ProjectReadResult<T> = { ok: true; value: T } | Failure;
export type { ProjectQuery as ListProjectsQuery } from './visible.ts';

export type WriteOptions = { idempotencyKey?: string };

export const failureOf = (error: IssueApiError): Failure => ({ ok: false, ...error });

function invalidInput(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): Failure {
  const first = error.issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return refuse('invalid_input', 400, { message: `${where}${first?.message ?? ''}` });
}

/** What a write of this module runs in: its transaction and the actor as the database says now. */
export type WriteContext = { tx: Tx; actor: ClientActor };

/**
 * One write, idempotent under `opts.idempotencyKey`. `work` makes the change and answers the ids of what it touched (small,
 * no text: they are what a replay stores); `view` turns those ids into the answer, both after a fresh change and on a
 * replay, where it runs against the database as it is now, so a person who lost access gets the refusal, never the
 * stored answer. The transaction id comes from the first request.
 */
export async function projectChange<Ids extends object, V>(
  orm: Orm,
  requested: ClientActor,
  opts: WriteOptions & { request: unknown },
  work: (context: WriteContext) => Promise<Ids>,
  view: (context: WriteContext, ids: Ids) => Promise<V>,
): Promise<ProjectResult<V>> {
  const key = opts.idempotencyKey;
  try {
    return await orm.transaction(async (tx) => {
      const claim =
        key === undefined
          ? null
          : await claimIdempotency(tx, requested, key, requestHashOf(opts.request));
      const fresh = await currentActor(tx, requested);
      if (!fresh) throw refusal('unauthenticated', 401);
      const context: WriteContext = { tx, actor: withClientOf(fresh, requested) };
      if (claim && 'replay' in claim) {
        const stored = (claim.replay.response ?? {}) as { txid?: unknown; ids?: unknown };
        if (typeof stored.txid !== 'number' || typeof stored.ids !== 'object' || !stored.ids) {
          throw refusal('not_found', 404);
        }
        const value = await view(context, stored.ids as Ids);
        return { ok: true as const, txid: stored.txid, value, replayed: true as const };
      }
      const ids = await work(context);
      const txid = await currentTxid(tx);
      if (key !== undefined) await storeIdempotent(tx, requested, key, 200, { txid, ids });
      return { ok: true as const, txid, value: await view(context, ids) };
    });
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}

/** The project the actor sees, row-locked for this transaction; 404 when they do not see it, 403 when `need` is `edit` and they may not. */
export async function lockProject(
  { tx, actor }: WriteContext,
  projectId: string,
  need: 'see' | 'edit',
): Promise<ProjectAccess> {
  const access = await loadVisibleProject(tx, actor, projectId, { lock: 'no key update' });
  if (!access) throw refusal('not_found', 404);
  if (need === 'edit' && !canEditProject(actor, access.teams)) throw refusal('forbidden', 403);
  return access;
}

/** Moves the project's `updated_at` forward, with whatever else the change sets. */
export const touchProject = (tx: Tx, workspaceId: string, projectId: string, set: object = {}) =>
  tx
    .update(project)
    .set({ ...set, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(project.workspaceId, workspaceId), eq(project.id, projectId)));

/** The answer of a write that returns nothing: it still checks that the person sees the project as it is now. */
export async function nothingBut(
  { tx, actor }: WriteContext,
  ids: { projectId: string },
): Promise<null> {
  if (!(await loadVisibleProject(tx, actor, ids.projectId))) throw refusal('not_found', 404);
  return null;
}

/** The people among `ids` who may be a lead or member of a project with these teams: active persons, not guests, who see one of the teams. */
async function eligiblePeople(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
  teams: readonly TeamAccess[],
): Promise<Set<string>> {
  const valid = ids.filter(isUuid);
  if (valid.length === 0) return new Set();
  const rows = await tx
    .select({
      id: member.id,
      role: member.role,
      teamId: teamMember.teamId,
    })
    .from(member)
    .leftJoin(
      teamMember,
      and(eq(teamMember.workspaceId, member.workspaceId), eq(teamMember.memberId, member.id)),
    )
    .where(
      and(
        eq(member.workspaceId, workspaceId),
        inArray(member.id, valid),
        eq(member.kind, 'person'),
        sql`${member.deactivatedAt} is null`,
      ),
    );
  const people = new Map<string, Actor>();
  for (const row of rows) {
    const person = people.get(row.id) ?? {
      workspaceId,
      memberId: row.id,
      role: row.role,
      teamIds: new Set<string>(),
    };
    if (row.teamId) (person.teamIds as Set<string>).add(row.teamId);
    people.set(row.id, person);
  }
  return new Set(
    [...people.values()]
      .filter((person) => person.role !== 'guest' && canSeeProject(person, teams))
      .map((person) => person.memberId),
  );
}

async function requireEligible(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
  teams: readonly TeamAccess[],
  field: string,
) {
  const ok = await eligiblePeople(tx, workspaceId, ids, teams);
  if (ids.some((id) => !ok.has(id))) throw invalidReference(field);
}

/** The teams among `ids` of the actor's workspace, with their privacy; a team that does not exist is simply missing. */
async function teamsOf(tx: Tx, workspaceId: string, ids: readonly string[]): Promise<TeamAccess[]> {
  const valid = ids.filter(isUuid);
  if (valid.length === 0) return [];
  return tx
    .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
    .from(team)
    .where(and(eq(team.workspaceId, workspaceId), inArray(team.id, valid)));
}

async function viewOf(
  { tx, actor }: WriteContext,
  ids: { projectId: string },
): Promise<ProjectDto> {
  const found = await readProject(tx, actor, ids.projectId);
  if (!found) throw refusal('not_found', 404);
  return found;
}

// ---- reads ----

/** One project with its content. 404 for a project the actor does not see. */
export async function getProject(
  orm: Orm,
  actor: ClientActor,
  projectId: string,
): Promise<ProjectReadResult<ProjectDto>> {
  const found = await readProject(orm, actor, projectId);
  return found ? { ok: true, value: found } : refuse('not_found', 404);
}

/** The projects the actor sees, newest first, one page at a time (default 100, at most 200). */
export function listProjects(
  orm: Orm,
  actor: ClientActor,
  query: ProjectQuery = {},
): Promise<ProjectReadResult<{ projects: ProjectDto[]; nextCursor: string | null }>> {
  return readProjectPage(orm, actor, query);
}

// ---- writes ----

/**
 * Creates a project. Every listed team must be one the actor sees (404 otherwise, a missing team included) and the actor
 * must not be a guest (403). The lead and the members must be active people, not guests, who see a team of the project.
 */
export async function createProject(
  orm: Orm,
  requested: ClientActor,
  input: ProjectCreateInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<ProjectDto>> {
  const parsed = projectCreateInput.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const data = parsed.data;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'project.create', ...data } },
    async ({ tx, actor }) => {
      const teams = await teamsOf(tx, actor.workspaceId, data.teamIds);
      if (
        teams.length !== data.teamIds.length ||
        teams.some((access) => !canSeeTeam(actor, access))
      ) {
        throw refusal('not_found', 404);
      }
      if (!canCreateProject(actor, teams)) throw refusal('forbidden', 403);
      const memberIds = (data.memberIds ?? []).filter((id) => id !== data.leadId);
      if (data.leadId) await requireEligible(tx, actor.workspaceId, [data.leadId], teams, 'leadId');
      await requireEligible(tx, actor.workspaceId, memberIds, teams, 'memberIds');

      const [created] = await tx
        .insert(project)
        .values({
          workspaceId: actor.workspaceId,
          name: data.name,
          icon: data.icon ?? null,
          summary: data.summary ?? '',
          content: data.content ?? '',
          leadId: data.leadId ?? null,
          status: data.status ?? 'backlog',
          startDate: data.startDate ?? null,
          targetDate: data.targetDate ?? null,
          createdBy: actor.memberId,
          createdAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .returning({ id: project.id });
      if (!created) throw new Error('project insert returned no row');
      await recordProjectCreated(tx, actor, { id: created.id, status: data.status ?? 'backlog' });
      await tx.insert(projectTeam).values(
        data.teamIds.map((teamId) => ({
          workspaceId: actor.workspaceId,
          projectId: created.id,
          teamId,
        })),
      );
      if (memberIds.length > 0) {
        await tx.insert(projectMember).values(
          memberIds.map((memberId) => ({
            workspaceId: actor.workspaceId,
            projectId: created.id,
            memberId,
          })),
        );
      }
      return { projectId: created.id };
    },
    viewOf,
  );
}

/** The fields whose before and after an event states (the others are named only). */
const VALUE_KEYS: ReadonlySet<string> = new Set(['status', 'leadId', 'startDate', 'targetDate']);

const SCALAR_FIELDS = [
  'name',
  'icon',
  'summary',
  'content',
  'leadId',
  'status',
  'startDate',
  'targetDate',
] as const;

/** Changes the project's own fields. A date order that the stored dates break is 400. A change that changes nothing writes nothing. */
export async function updateProject(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  patch: ProjectUpdateInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  const parsed = projectUpdateInput.safeParse(patch);
  if (!parsed.success) return invalidInput(parsed.error);
  const changes = parsed.data;
  if (!isUuid(projectId)) return refuse('not_found', 404);
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'project.update', projectId, changes } },
    async (context) => {
      const { tx, actor } = context;
      const { row, teams } = await lockProject(context, projectId, 'edit');
      const set: Partial<Record<(typeof SCALAR_FIELDS)[number], unknown>> = {};
      for (const field of SCALAR_FIELDS) {
        const next = changes[field];
        if (next !== undefined && next !== row[field]) set[field] = next;
      }
      const start = changes.startDate !== undefined ? changes.startDate : row.startDate;
      const target = changes.targetDate !== undefined ? changes.targetDate : row.targetDate;
      if (start && target && target < start) {
        throw refusal('invalid_input', 400, {
          message: 'targetDate: targetDate is before startDate',
        });
      }
      if (typeof set.leadId === 'string') {
        await requireEligible(tx, actor.workspaceId, [set.leadId], teams, 'leadId');
      }
      if (Object.keys(set).length > 0) {
        await touchProject(tx, actor.workspaceId, row.id, set);
        const changes: Record<string, FieldChange> = {};
        for (const key of Object.keys(set) as (keyof typeof set)[]) {
          changes[key] = VALUE_KEYS.has(key)
            ? { from: row[key as 'status'] ?? null, to: (set[key] as string | null) ?? null }
            : KEY_ONLY;
        }
        await recordProjectChanged(tx, actor, row.id, changes);
        if (set.status !== undefined) {
          await recordProjectStatusChanged(tx, actor, row.id, row.status, set.status as string);
        }
      }
      return { projectId: row.id };
    },
    nothingBut,
  );
}

/** The lead of a project, or none: a person who sees a team of it (422 otherwise). */
export function setProjectLead(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  leadId: string | null,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  return updateProject(orm, requested, projectId, { leadId }, opts);
}

async function setArchived(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  archived: boolean,
  opts: WriteOptions,
): Promise<ProjectResult<null>> {
  if (!isUuid(projectId)) return refuse('not_found', 404);
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: archived ? 'project.archive' : 'project.unarchive', projectId } },
    async (context) => {
      const { row } = await lockProject(context, projectId, 'edit');
      if ((row.archivedAt !== null) !== archived) {
        await touchProject(context.tx, context.actor.workspaceId, row.id, {
          archivedAt: archived ? sql`clock_timestamp()` : null,
        });
        await recordProjectChanged(context.tx, context.actor, row.id, {
          archived: { from: !archived, to: archived },
        });
      }
      return { projectId: row.id };
    },
    nothingBut,
  );
}

/** Archives a project: it leaves the default list and keeps everything. Doing it twice changes nothing. */
export const archiveProject = (
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  opts: WriteOptions = {},
) => setArchived(orm, requested, projectId, true, opts);

export const unarchiveProject = (
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  opts: WriteOptions = {},
) => setArchived(orm, requested, projectId, false, opts);

/** Replaces the people on the project besides its lead. A lead named in the list stays the lead and is not listed twice. */
export async function setProjectMembers(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  memberIds: string[],
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  const parsed = projectMembersInput.safeParse({ memberIds });
  if (!parsed.success) return invalidInput(parsed.error);
  if (!isUuid(projectId)) return refuse('not_found', 404);
  const wanted = parsed.data.memberIds;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'project.members', projectId, memberIds: wanted } },
    async (context) => {
      const { tx, actor } = context;
      const { row, teams } = await lockProject(context, projectId, 'edit');
      const next = wanted.filter((id) => id !== row.leadId);
      await requireEligible(tx, actor.workspaceId, next, teams, 'memberIds');
      const current = await tx
        .select({ memberId: projectMember.memberId })
        .from(projectMember)
        .where(
          and(
            eq(projectMember.workspaceId, actor.workspaceId),
            eq(projectMember.projectId, row.id),
          ),
        );
      const have = new Set(current.map((entry) => entry.memberId));
      const drop = [...have].filter((id) => !next.includes(id));
      const add = next.filter((id) => !have.has(id));
      if (drop.length > 0) {
        await tx
          .delete(projectMember)
          .where(and(eq(projectMember.projectId, row.id), inArray(projectMember.memberId, drop)));
      }
      if (add.length > 0) {
        await tx.insert(projectMember).values(
          add.map((memberId) => ({
            workspaceId: actor.workspaceId,
            projectId: row.id,
            memberId,
          })),
        );
      }
      if (drop.length > 0 || add.length > 0) {
        await touchProject(tx, actor.workspaceId, row.id);
        await recordProjectChanged(tx, actor, row.id, { members: KEY_ONLY });
      }
      return { projectId: row.id };
    },
    nothingBut,
  );
}

/** Adds a team the actor sees to a project they may edit. A team that is already on it changes nothing. */
export async function addProjectTeam(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  teamId: string,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  if (!isUuid(projectId)) return refuse('not_found', 404);
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'project.team.add', projectId, teamId } },
    async (context) => {
      const { tx, actor } = context;
      const { row, teams } = await lockProject(context, projectId, 'see');
      const [access] = await teamsOf(tx, actor.workspaceId, [teamId]);
      if (!access || !canSeeTeam(actor, access)) throw refusal('not_found', 404);
      if (!canAddTeamToProject(actor, teams, access)) throw refusal('forbidden', 403);
      if (!teams.some((existing) => existing.id === access.id)) {
        await tx
          .insert(projectTeam)
          .values({ workspaceId: actor.workspaceId, projectId: row.id, teamId: access.id });
        await touchProject(tx, actor.workspaceId, row.id);
        await recordProjectChanged(tx, actor, row.id, { teams: KEY_ONLY });
      }
      return { projectId: row.id };
    },
    nothingBut,
  );
}

/**
 * Removes a team from a project. The last team cannot go (422), and a team that still has issues or documents in the
 * project cannot either (409 `team_in_use`, with how many). The caller edits the project, so they see every one of its
 * teams and the counts are of issues they can see.
 */
export async function removeProjectTeam(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  teamId: string,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  if (!isUuid(projectId)) return refuse('not_found', 404);
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'project.team.remove', projectId, teamId } },
    async (context) => {
      const { tx, actor } = context;
      const { row, teams } = await lockProject(context, projectId, 'edit');
      if (!teams.some((existing) => existing.id === teamId)) throw refusal('not_found', 404);
      if (teams.length === 1) {
        throw refusal('invalid_input', 422, {
          message: 'A project keeps at least one team.',
          details: { field: 'teamId', reason: 'last_team' },
        });
      }
      const counts = await teamUse(tx, actor.workspaceId, row.id, teamId);
      if (counts.issues > 0 || counts.documents > 0) {
        throw refusal('team_in_use', 409, { details: counts });
      }
      await tx
        .delete(projectTeam)
        .where(and(eq(projectTeam.projectId, row.id), eq(projectTeam.teamId, teamId)));
      await touchProject(tx, actor.workspaceId, row.id);
      await recordProjectChanged(tx, actor, row.id, { teams: KEY_ONLY });
      return { projectId: row.id };
    },
    nothingBut,
  );
}

/** How many issues and documents of one team sit in a project, archived ones included (they keep the project id). */
async function teamUse(
  tx: Tx,
  workspaceId: string,
  projectId: string,
  teamId: string,
): Promise<{ issues: number; documents: number }> {
  const { rows } = await tx.execute<{ issues: number; documents: number }>(sql`
    select
      (select count(*)::int from issue where workspace_id = ${workspaceId} and project_id = ${projectId} and team_id = ${teamId}) as issues,
      (select count(*)::int from document where workspace_id = ${workspaceId} and project_id = ${projectId} and team_id = ${teamId}) as documents`);
  return { issues: rows[0]?.issues ?? 0, documents: rows[0]?.documents ?? 0 };
}
