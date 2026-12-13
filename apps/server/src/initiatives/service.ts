// Initiatives (spec section 6): a named group of projects, seen by everybody who is not a guest. The initiative is not tied
// to a team, but its projects are: what a reader gets back is only the projects they see, and the numbers (how many
// projects, how many in each status, how far along) are counted over those projects alone, so a hidden project moves
// nothing a reader can count by hand. A person who replaces the list of projects changes only the part they see: links to
// projects they cannot see stay as they are.

import {
  type InitiativeRow,
  initiative,
  initiativeProject,
  member,
  type ProjectRow,
  projectStatus,
} from '@torch/shared/db/schema';
import {
  canCreateInitiative,
  canManageInitiative,
  canSeeInitiative,
} from '@torch/shared/permissions';
import {
  type InitiativeCreateInput,
  type InitiativeUpdateInput,
  initiativeCreateInput,
  initiativeProjectsInput,
  initiativeUpdateInput,
} from '@torch/shared/planning/projects';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { invalidReference, refusal } from '../issues/errors.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import type { ProjectDto } from '../projects/dto.ts';
import {
  type ProjectResult,
  projectChange,
  type WriteContext,
  type WriteOptions,
} from '../projects/service.ts';
import { loadVisibleProject, readProjectsByIds, visibleProjectIds } from '../projects/visible.ts';
import { isUuid } from '../util/uuid.ts';

type Db = Orm | Tx;

/** The numbers of an initiative, over the projects the reader sees (archived projects are out of scope). */
export type InitiativeRollup = {
  projectCount: number;
  statusCounts: Record<ProjectRow['status'], number>;
  /** The mean of each project's share of issues done (0 to 1); a project with no issues counts 1 when completed, else 0. */
  averageProgress: number;
};

export type InitiativeDto = {
  id: string;
  name: string;
  description: string;
  ownerId: string | null;
  targetDate: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** The linked projects the reader sees. */
  projectIds: string[];
  rollup: InitiativeRollup;
};
export type InitiativeDetailDto = Omit<InitiativeDto, 'projectIds'> & { projects: ProjectDto[] };

export type InitiativeReadResult<T> = { ok: true; value: T } | Failure;

function invalidInput(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): Failure {
  const first = error.issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return refuse('invalid_input', 400, { message: `${where}${first?.message ?? ''}` });
}

const progressOf = (project: ProjectDto): number =>
  project.progress.issues === 0
    ? project.status === 'completed'
      ? 1
      : 0
    : project.progress.done / project.progress.issues;

export function rollupOf(projects: readonly ProjectDto[]): InitiativeRollup {
  const statusCounts = Object.fromEntries(
    projectStatus.enumValues.map((status) => [status, 0]),
  ) as InitiativeRollup['statusCounts'];
  let total = 0;
  for (const project of projects) {
    statusCounts[project.status] += 1;
    total += progressOf(project);
  }
  return {
    projectCount: projects.length,
    statusCounts,
    averageProgress:
      projects.length === 0 ? 0 : Math.round((total / projects.length) * 10_000) / 10_000,
  };
}

const base = (row: InitiativeRow) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  ownerId: row.ownerId,
  targetDate: row.targetDate,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  archivedAt: row.archivedAt?.toISOString() ?? null,
});

/** The ids of the projects linked to these initiatives that the reader sees, per initiative. Hidden links never leave the database. */
async function visibleLinks(
  db: Db,
  actor: ClientActor,
  initiativeIds: readonly string[],
): Promise<Map<string, string[]>> {
  const links = new Map<string, string[]>();
  if (initiativeIds.length === 0) return links;
  const rows = await db
    .select({
      initiativeId: initiativeProject.initiativeId,
      projectId: initiativeProject.projectId,
    })
    .from(initiativeProject)
    .where(
      and(
        eq(initiativeProject.workspaceId, actor.workspaceId),
        inArray(initiativeProject.initiativeId, [...initiativeIds]),
        sql`${initiativeProject.projectId} in ${visibleProjectIds(actor)}`,
      ),
    );
  for (const row of rows) {
    links.set(row.initiativeId, [...(links.get(row.initiativeId) ?? []), row.projectId]);
  }
  return links;
}

async function build(
  db: Db,
  actor: ClientActor,
  rows: readonly InitiativeRow[],
): Promise<{ row: InitiativeRow; projects: ProjectDto[] }[]> {
  const links = await visibleLinks(
    db,
    actor,
    rows.map((row) => row.id),
  );
  const all = await readProjectsByIds(db, actor, [...new Set([...links.values()].flat())]);
  const byId = new Map(all.filter((p) => p.archivedAt === null).map((p) => [p.id, p]));
  return rows.map((row) => ({
    row,
    projects: (links.get(row.id) ?? []).flatMap((id) => byId.get(id) ?? []),
  }));
}

/** One initiative with its visible projects and their rollup. Guests get 403, an unknown id 404. */
export async function getInitiative(
  orm: Orm,
  actor: ClientActor,
  initiativeId: string,
): Promise<InitiativeReadResult<InitiativeDetailDto>> {
  if (!canSeeInitiative(actor)) return refuse('forbidden', 403);
  if (!isUuid(initiativeId)) return refuse('not_found', 404);
  const [row] = await orm
    .select()
    .from(initiative)
    .where(and(eq(initiative.workspaceId, actor.workspaceId), eq(initiative.id, initiativeId)));
  if (!row) return refuse('not_found', 404);
  const [built] = await build(orm, actor, [row]);
  const projects = built?.projects ?? [];
  return { ok: true, value: { ...base(row), projects, rollup: rollupOf(projects) } };
}

/** The initiatives, newest first, each with the ids of its visible projects and their rollup. */
export async function listInitiatives(
  orm: Orm,
  actor: ClientActor,
  q: { includeArchived?: boolean },
): Promise<InitiativeReadResult<{ initiatives: InitiativeDto[] }>> {
  if (!canSeeInitiative(actor)) return refuse('forbidden', 403);
  const rows = await orm
    .select()
    .from(initiative)
    .where(
      and(
        eq(initiative.workspaceId, actor.workspaceId),
        q.includeArchived ? undefined : sql`${initiative.archivedAt} is null`,
      ),
    )
    .orderBy(desc(initiative.createdAt), desc(initiative.id));
  const built = await build(orm, actor, rows);
  return {
    ok: true,
    value: {
      initiatives: built.map(({ row, projects }) => ({
        ...base(row),
        projectIds: projects.map((p) => p.id),
        rollup: rollupOf(projects),
      })),
    },
  };
}

type Ids = { initiativeId: string };

async function viewOf({ tx, actor }: WriteContext, ids: Ids): Promise<InitiativeDetailDto> {
  const found = await getInitiative(tx as unknown as Orm, actor, ids.initiativeId);
  if (!found.ok) throw refusal(found.code, found.status);
  return found.value;
}

async function nothing({ tx, actor }: WriteContext, ids: Ids): Promise<null> {
  const [row] = await tx
    .select({ id: initiative.id })
    .from(initiative)
    .where(and(eq(initiative.workspaceId, actor.workspaceId), eq(initiative.id, ids.initiativeId)));
  if (!row) throw refusal('not_found', 404);
  return null;
}

/** An owner of an initiative: an active person of the workspace who is not a guest. */
async function requireOwner(tx: Tx, workspaceId: string, ownerId: string): Promise<void> {
  if (!isUuid(ownerId)) throw invalidReference('ownerId');
  const [row] = await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.workspaceId, workspaceId),
        eq(member.id, ownerId),
        eq(member.kind, 'person'),
        sql`${member.deactivatedAt} is null`,
        sql`${member.role} <> 'guest'`,
      ),
    );
  if (!row) throw invalidReference('ownerId');
}

/** The initiative, locked; 404 if missing, 403 if the actor may not manage it. */
async function lockInitiative({ tx, actor }: WriteContext, initiativeId: string) {
  if (!canSeeInitiative(actor)) throw refusal('forbidden', 403);
  if (!isUuid(initiativeId)) throw refusal('not_found', 404);
  const [row] = await tx
    .select()
    .from(initiative)
    .where(and(eq(initiative.workspaceId, actor.workspaceId), eq(initiative.id, initiativeId)))
    .for('no key update');
  if (!row) throw refusal('not_found', 404);
  if (!canManageInitiative(actor, row)) throw refusal('forbidden', 403);
  return row;
}

const touch = (tx: Tx, workspaceId: string, initiativeId: string, set: object = {}) =>
  tx
    .update(initiative)
    .set({ ...set, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(initiative.workspaceId, workspaceId), eq(initiative.id, initiativeId)));

/** Creates an initiative: owners and admins. */
export async function createInitiative(
  orm: Orm,
  requested: ClientActor,
  input: InitiativeCreateInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<InitiativeDetailDto>> {
  if (!canSeeInitiative(requested)) return refuse('forbidden', 403);
  const parsed = initiativeCreateInput.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const data = parsed.data;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'initiative.create', ...data } },
    async ({ tx, actor }) => {
      if (!canCreateInitiative(actor)) throw refusal('forbidden', 403);
      if (data.ownerId) await requireOwner(tx, actor.workspaceId, data.ownerId);
      const [created] = await tx
        .insert(initiative)
        .values({
          workspaceId: actor.workspaceId,
          name: data.name,
          description: data.description ?? '',
          ownerId: data.ownerId ?? null,
          targetDate: data.targetDate ?? null,
          createdAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .returning({ id: initiative.id });
      if (!created) throw new Error('initiative insert returned no row');
      return { initiativeId: created.id };
    },
    viewOf,
  );
}

/** Changes an initiative's fields: owners and admins, or its owner. */
export async function updateInitiative(
  orm: Orm,
  requested: ClientActor,
  initiativeId: string,
  patch: InitiativeUpdateInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  if (!canSeeInitiative(requested)) return refuse('forbidden', 403);
  const parsed = initiativeUpdateInput.safeParse(patch);
  if (!parsed.success) return invalidInput(parsed.error);
  const changes = parsed.data;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'initiative.update', initiativeId, changes } },
    async (context) => {
      const { tx, actor } = context;
      const row = await lockInitiative(context, initiativeId);
      const set: Record<string, unknown> = {};
      for (const field of ['name', 'description', 'ownerId', 'targetDate'] as const) {
        const next = changes[field];
        if (next !== undefined && next !== row[field]) set[field] = next;
      }
      if (typeof set.ownerId === 'string') await requireOwner(tx, actor.workspaceId, set.ownerId);
      if (Object.keys(set).length > 0) await touch(tx, actor.workspaceId, row.id, set);
      return { initiativeId: row.id };
    },
    nothing,
  );
}

async function setArchived(
  orm: Orm,
  requested: ClientActor,
  initiativeId: string,
  archived: boolean,
  opts: WriteOptions,
): Promise<ProjectResult<null>> {
  if (!canSeeInitiative(requested)) return refuse('forbidden', 403);
  return projectChange(
    orm,
    requested,
    {
      ...opts,
      request: { op: archived ? 'initiative.archive' : 'initiative.unarchive', initiativeId },
    },
    async (context) => {
      const row = await lockInitiative(context, initiativeId);
      if ((row.archivedAt !== null) !== archived) {
        await touch(context.tx, context.actor.workspaceId, row.id, {
          archivedAt: archived ? sql`clock_timestamp()` : null,
        });
      }
      return { initiativeId: row.id };
    },
    nothing,
  );
}

export const archiveInitiative = (
  orm: Orm,
  requested: ClientActor,
  initiativeId: string,
  opts: WriteOptions = {},
) => setArchived(orm, requested, initiativeId, true, opts);

export const unarchiveInitiative = (
  orm: Orm,
  requested: ClientActor,
  initiativeId: string,
  opts: WriteOptions = {},
) => setArchived(orm, requested, initiativeId, false, opts);

/**
 * Replaces the projects of an initiative. Every listed project must be one the actor sees (404 otherwise, whatever the
 * reason). Links to projects the actor cannot see are left as they are: replacing the list changes the part of it they see.
 */
export async function setInitiativeProjects(
  orm: Orm,
  requested: ClientActor,
  initiativeId: string,
  projectIds: string[],
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  if (!canSeeInitiative(requested)) return refuse('forbidden', 403);
  const parsed = initiativeProjectsInput.safeParse({ projectIds });
  if (!parsed.success) return invalidInput(parsed.error);
  const wanted = parsed.data.projectIds;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'initiative.projects', initiativeId, projectIds: wanted } },
    async (context) => {
      const { tx, actor } = context;
      const row = await lockInitiative(context, initiativeId);
      for (const id of wanted) {
        if (!(await loadVisibleProject(tx, actor, id))) throw refusal('not_found', 404);
      }
      const seen = await tx
        .select({ projectId: initiativeProject.projectId })
        .from(initiativeProject)
        .where(
          and(
            eq(initiativeProject.workspaceId, actor.workspaceId),
            eq(initiativeProject.initiativeId, row.id),
            sql`${initiativeProject.projectId} in ${visibleProjectIds(actor)}`,
          ),
        );
      const have = new Set(seen.map((link) => link.projectId));
      const drop = [...have].filter((id) => !wanted.includes(id));
      const add = wanted.filter((id) => !have.has(id));
      if (drop.length > 0) {
        await tx
          .delete(initiativeProject)
          .where(
            and(
              eq(initiativeProject.initiativeId, row.id),
              inArray(initiativeProject.projectId, drop),
            ),
          );
      }
      if (add.length > 0) {
        await tx
          .insert(initiativeProject)
          .values(
            add.map((projectId) => ({
              workspaceId: actor.workspaceId,
              initiativeId: row.id,
              projectId,
            })),
          )
          .onConflictDoNothing();
      }
      if (drop.length > 0 || add.length > 0) await touch(tx, actor.workspaceId, row.id);
      return { initiativeId: row.id };
    },
    nothing,
  );
}

export type { WriteContext };
