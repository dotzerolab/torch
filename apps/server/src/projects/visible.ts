// The one place that reads the `project` table, and the one rule for who sees a project (spec section 6): a person sees a
// project when they see at least one of its teams (`canSeeProject`). A project whose teams are all invisible to the person
// does not exist for them: it is in no list, no count, no progress number, no rollup, and every id of it answers 404.
//
// Every query of the table is here, written once. `visible.test.ts` reads the source tree and fails when another module
// selects from `project`, so there is no second copy of the rule to drift. (The one exception is the check an issue makes
// on the project it is assigned to, `issues/planning-refs.ts`; the same test holds it to this rule.) What this module hands
// out is already filtered: the teams of a project are the ones the reader sees, the progress counts the issues of those
// teams, and a lead or member the reader may not see is left out.
import {
  issue,
  type ProjectRow,
  project,
  projectMember,
  projectTeam,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { type Actor, canSeeProject, type TeamAccess } from '@torch/shared/permissions';
import {
  type AnyColumn,
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { isUuid } from '../util/uuid.ts';
import { EMPTY_PROGRESS, type ProjectDto, type ProjectProgress, toProjectDto } from './dto.ts';

type Db = Orm | Tx;

const list = (values: readonly string[]): SQL =>
  sql.join(
    values.map((value) => sql`${value}::uuid`),
    sql`, `,
  );

/**
 * The teams the actor sees, as a subquery of ids: a team of their own workspace that they belong to, or a public one when
 * they are not a guest (the SQL form of `canSeeTeam`).
 */
export function visibleTeamIds(actor: Actor): SQL<string> {
  const own =
    actor.teamIds.size > 0 ? sql`${team.id} in (${list([...actor.teamIds])})` : sql`false`;
  const open = actor.role === 'guest' ? sql`false` : sql`${team.private} = false`;
  return sql<string>`(select ${team.id} from ${team} where ${team.workspaceId} = ${actor.workspaceId} and (${own} or ${open}))`;
}

/**
 * The projects the actor sees, as a subquery of ids: every project with at least one visible team (the SQL form of
 * `canSeeProject`). Use it as `inArray(project.id, visibleProjectIds(actor))` in every query over projects.
 */
export function visibleProjectIds(actor: Actor): SQL<string> {
  return sql<string>`(select ${projectTeam.projectId} from ${projectTeam} where ${projectTeam.workspaceId} = ${actor.workspaceId} and ${projectTeam.teamId} in ${visibleTeamIds(actor)})`;
}

/** Which of these projects the actor sees, in one query (for a list of ids that came from somewhere else, such as a report). */
export async function visibleAmong(
  db: Db,
  actor: Actor,
  projectIds: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(projectIds.filter(isUuid))];
  if (wanted.length === 0) return new Set();
  const rows = await db
    .select({ id: project.id })
    .from(project)
    .where(
      and(
        eq(project.workspaceId, actor.workspaceId),
        inArray(project.id, wanted),
        inArray(project.id, visibleProjectIds(actor)),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/** What a write needs to know about a project it is about to change: the row and every one of its teams. Never leaves the server. */
export type ProjectAccess = { row: ProjectRow; teams: TeamAccess[] };

/**
 * One project the actor sees, or null (a missing project, one of another workspace, a malformed id and a project seen
 * through no visible team are all the same answer). `lock` takes the row lock first: `no key update` for a writer (like
 * every row lock of the server), `share` for a check that must not run against a project that is being changed.
 */
export async function loadVisibleProject(
  db: Db,
  actor: Actor,
  projectId: string,
  opts: { lock?: 'share' | 'no key update' } = {},
): Promise<ProjectAccess | null> {
  if (!isUuid(projectId)) return null;
  const query = db
    .select()
    .from(project)
    .where(and(eq(project.workspaceId, actor.workspaceId), eq(project.id, projectId)));
  const [row] = opts.lock ? await query.for(opts.lock) : await query;
  if (!row) return null;
  const teams: TeamAccess[] = await db
    .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
    .from(projectTeam)
    .innerJoin(
      team,
      and(eq(team.workspaceId, projectTeam.workspaceId), eq(team.id, projectTeam.teamId)),
    )
    .where(and(eq(projectTeam.workspaceId, actor.workspaceId), eq(projectTeam.projectId, row.id)));
  return canSeeProject(actor, teams) ? { row, teams } : null;
}

/** Whether a member (a column) may be shown to the actor: everybody for a person who is not a guest; a guest sees the people who share a team with them. */
export function memberVisible(actor: Actor, column: AnyColumn): SQL {
  if (actor.role !== 'guest') return sql`true`;
  const mine =
    actor.teamIds.size > 0
      ? sql`exists (select 1 from ${teamMember} where ${teamMember.workspaceId} = ${actor.workspaceId} and ${teamMember.memberId} = ${column} and ${teamMember.teamId} in (${list([...actor.teamIds])}))`
      : sql`false`;
  return sql`(${column} = ${actor.memberId} or ${mine})`;
}

export type ProjectQuery = {
  status?: ProjectRow['status'];
  /** Any of these statuses (an empty list matches nothing); `status` is the same for one. */
  statuses?: readonly ProjectRow['status'][];
  leadId?: string;
  teamId?: string;
  /** A part of the name, any case; `%` and `_` are ordinary characters. */
  text?: string;
  includeArchived?: boolean;
  cursor?: string;
  limit?: number;
};
export const DEFAULT_PROJECT_LIMIT = 100;
export const MAX_PROJECT_LIMIT = 200;

// A cursor is the creation time of the last project seen, with microseconds (a JavaScript Date keeps milliseconds only),
// and its id. Opaque to callers. Creation time never changes, so a walk neither repeats nor skips a project.
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
export const encodeCursor = (stamp: string, id: string) =>
  Buffer.from(`${stamp}|${id}`, 'utf8').toString('base64url');

export function decodeCursor(cursor: string): { stamp: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  const [stamp, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !stamp || !id || !STAMP.test(stamp) || !isUuid(id)) return null;
  return { stamp, id };
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

const { content: _content, ...LIST_COLUMNS } = getTableColumns(project);

/**
 * The projects among `where` that the actor sees, newest first, with what a reader may know of each: its visible teams
 * and members, its progress over visible issues, and whether the reader edits it. Two statements however many rows: the
 * page (with the lists as subqueries) and one grouped count over the page's ids.
 */
async function readViews(
  db: Db,
  actor: Actor,
  where: (SQL | undefined)[],
  opts: { withContent: boolean; limit?: number; order?: boolean },
): Promise<{ dto: ProjectDto; stamp: string }[]> {
  const visibleTeams = visibleTeamIds(actor);
  const columns = opts.withContent ? getTableColumns(project) : LIST_COLUMNS;
  const rows = await db
    .select({
      ...columns,
      stamp: sql<string>`to_char(${project.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      teamIds: sql<
        string[]
      >`coalesce((select array_agg(${projectTeam.teamId}::text order by ${projectTeam.teamId}) from ${projectTeam} where ${projectTeam.projectId} = ${project.id} and ${projectTeam.teamId} in ${visibleTeams}), '{}')`,
      memberIds: sql<
        string[]
      >`coalesce((select array_agg(${projectMember.memberId}::text order by ${projectMember.memberId}) from ${projectMember} where ${projectMember.projectId} = ${project.id} and ${memberVisible(actor, projectMember.memberId)}), '{}')`,
      leadVisible: sql<boolean>`(${project.leadId} is not null and ${memberVisible(actor, project.leadId)})`,
      canEdit: sql<boolean>`(${sql.raw(actor.role === 'guest' ? 'false' : 'true')} and not exists (select 1 from ${projectTeam} where ${projectTeam.projectId} = ${project.id} and ${projectTeam.teamId} not in ${visibleTeams}))`,
    })
    .from(project)
    .where(
      and(
        eq(project.workspaceId, actor.workspaceId),
        sql`${project.id} in ${visibleProjectIds(actor)}`,
        ...where,
      ),
    )
    .orderBy(...(opts.order === false ? [] : [desc(project.createdAt), desc(project.id)]))
    .limit(opts.limit ?? MAX_PROJECT_LIMIT + 1);
  if (rows.length === 0) return [];

  const progress = await progressOf(
    db,
    actor,
    rows.map((row) => row.id),
  );
  return rows.map(({ stamp, teamIds, memberIds, leadVisible, canEdit, ...row }) => ({
    stamp,
    dto: toProjectDto(row as Omit<ProjectRow, 'content'> & { content?: string }, {
      teamIds,
      memberIds,
      leadVisible: leadVisible === true,
      canEdit: canEdit === true,
      progress: progress.get(row.id) ?? EMPTY_PROGRESS,
    }),
  }));
}

/**
 * Progress of each project over the issues of teams the actor sees: archived and canceled issues are out of scope, an
 * issue with no estimate counts for zero points. The one statement that counts issues of a project.
 */
async function progressOf(
  db: Db,
  actor: Actor,
  projectIds: readonly string[],
): Promise<Map<string, ProjectProgress>> {
  const rows = await db
    .select({
      projectId: issue.projectId,
      issues: sql<number>`count(*)::int`,
      done: sql<number>`(count(*) filter (where ${issue.completedAt} is not null))::int`,
      points: sql<number>`coalesce(sum(${issue.estimate}), 0)::int`,
      donePoints: sql<number>`coalesce(sum(${issue.estimate}) filter (where ${issue.completedAt} is not null), 0)::int`,
    })
    .from(issue)
    .where(
      and(
        eq(issue.workspaceId, actor.workspaceId),
        sql`${issue.projectId} in (${list(projectIds)})`,
        sql`${issue.archivedAt} is null and ${issue.canceledAt} is null`,
        sql`${issue.teamId} in ${visibleTeamIds(actor)}`,
      ),
    )
    .groupBy(issue.projectId);
  return new Map(
    rows.flatMap((row) =>
      row.projectId === null
        ? []
        : [
            [
              row.projectId,
              {
                issues: row.issues,
                done: row.done,
                points: row.points,
                donePoints: row.donePoints,
              },
            ],
          ],
    ),
  );
}

/** One project the actor sees, with its content; null when they do not see it. */
export async function readProject(
  db: Db,
  actor: Actor,
  projectId: string,
): Promise<ProjectDto | null> {
  if (!isUuid(projectId)) return null;
  const [found] = await readViews(db, actor, [eq(project.id, projectId)], {
    withContent: true,
    limit: 1,
  });
  return found?.dto ?? null;
}

/** The projects among `projectIds` that the actor sees (the others are not mentioned), without their content. */
export async function readProjectsByIds(
  db: Db,
  actor: Actor,
  projectIds: readonly string[],
): Promise<ProjectDto[]> {
  const valid = projectIds.filter(isUuid);
  if (valid.length === 0) return [];
  const found = await readViews(db, actor, [sql`${project.id} in (${list(valid)})`], {
    withContent: false,
    limit: valid.length,
  });
  return found.map((entry) => entry.dto);
}

/** A page of the projects the actor sees. */
export async function readProjectPage(
  db: Db,
  actor: Actor,
  q: ProjectQuery,
): Promise<{ ok: true; value: { projects: ProjectDto[]; nextCursor: string | null } } | Failure> {
  const limit = q.limit ?? DEFAULT_PROJECT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROJECT_LIMIT) {
    return refuse('invalid_input', 400, {
      message: `limit must be an integer from 1 to ${MAX_PROJECT_LIMIT}.`,
    });
  }
  const cursor = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
  if (q.cursor !== undefined && !cursor) {
    return refuse('invalid_input', 400, { message: 'cursor is not valid.' });
  }
  if (q.leadId !== undefined && !isUuid(q.leadId)) {
    return refuse('invalid_input', 400, { message: 'leadId must be an id.' });
  }
  if (q.teamId !== undefined) {
    // A team the actor cannot see is no filter at all: 404, like the team itself.
    if (!isUuid(q.teamId)) return refuse('not_found', 404);
    const [visible] = await db
      .select({ id: team.id })
      .from(team)
      .where(and(eq(team.id, q.teamId), sql`${team.id} in ${visibleTeamIds(actor)}`));
    if (!visible) return refuse('not_found', 404);
  }
  const text = q.text?.trim();
  const found = await readViews(
    db,
    actor,
    [
      q.includeArchived ? undefined : sql`${project.archivedAt} is null`,
      q.status ? eq(project.status, q.status) : undefined,
      q.statuses
        ? q.statuses.length > 0
          ? inArray(project.status, [...q.statuses])
          : sql`false`
        : undefined,
      // A guest filters by a lead they may see: a hidden lead matches nothing, so the filter tells nothing about them.
      q.leadId
        ? and(eq(project.leadId, q.leadId), memberVisible(actor, project.leadId))
        : undefined,
      q.teamId
        ? sql`exists (select 1 from ${projectTeam} where ${projectTeam.projectId} = ${project.id} and ${projectTeam.teamId} = ${q.teamId}::uuid)`
        : undefined,
      text ? sql`${project.name} ilike ${`%${escapeLike(text)}%`} escape '\\'` : undefined,
      cursor
        ? sql`(${project.createdAt}, ${project.id}) < (${cursor.stamp}::timestamptz, ${cursor.id}::uuid)`
        : undefined,
    ],
    { withContent: false, limit: limit + 1 },
  );
  const page = found.slice(0, limit);
  const last = page.at(-1);
  return {
    ok: true,
    value: {
      projects: page.map((entry) => entry.dto),
      nextCursor: found.length > limit && last ? encodeCursor(last.stamp, last.dto.id) : null,
    },
  };
}
