// Milestones of a project: a name, a date and an order, and the issues that point at them. They follow the project: the
// project row is locked first, a person who does not see the project gets 404 on every milestone of it, and editing needs
// the same right as editing the project (`canEditProject`). Deleting a milestone clears the milestone of its issues and
// keeps their project (the foreign key does it; nothing here touches an issue).
import { issue, type ProjectMilestoneRow, projectMilestone } from '@torch/shared/db/schema';
import type { Actor } from '@torch/shared/permissions';
import {
  type MilestoneCreateInput,
  type MilestoneUpdateInput,
  milestoneCreateInput,
  milestoneOrderInput,
  milestoneUpdateInput,
} from '@torch/shared/planning/projects';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { invalidReference, refusal } from '../issues/errors.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import type { MilestoneDto } from './dto.ts';
import { KEY_ONLY, recordProjectChanged } from './events.ts';
import {
  lockProject,
  nothingBut,
  type ProjectReadResult,
  type ProjectResult,
  projectChange,
  touchProject,
  type WriteContext,
  type WriteOptions,
} from './service.ts';
import { loadVisibleProject, visibleTeamIds } from './visible.ts';

type Db = Orm | Tx;

function invalidInput(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): Failure {
  const first = error.issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return refuse('invalid_input', 400, { message: `${where}${first?.message ?? ''}` });
}

function toDto(row: ProjectMilestoneRow, counts: { issues: number; done: number }): MilestoneDto {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    description: row.description,
    targetDate: row.targetDate,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    issues: counts.issues,
    done: counts.done,
  };
}

/** The milestones of a project in their order, with the issue counts the reader may know (issues of teams they see). */
async function readMilestones(db: Db, actor: Actor, projectId: string): Promise<MilestoneDto[]> {
  const rows = await db
    .select()
    .from(projectMilestone)
    .where(
      and(
        eq(projectMilestone.workspaceId, actor.workspaceId),
        eq(projectMilestone.projectId, projectId),
      ),
    )
    .orderBy(
      asc(projectMilestone.sortOrder),
      asc(projectMilestone.createdAt),
      asc(projectMilestone.id),
    );
  if (rows.length === 0) return [];
  const counts = await db
    .select({
      milestoneId: issue.projectMilestoneId,
      issues: sql<number>`count(*)::int`,
      done: sql<number>`(count(*) filter (where ${issue.completedAt} is not null))::int`,
    })
    .from(issue)
    .where(
      and(
        eq(issue.workspaceId, actor.workspaceId),
        eq(issue.projectId, projectId),
        sql`${issue.projectMilestoneId} is not null`,
        sql`${issue.archivedAt} is null and ${issue.canceledAt} is null`,
        sql`${issue.teamId} in ${visibleTeamIds(actor)}`,
      ),
    )
    .groupBy(issue.projectMilestoneId);
  const byId = new Map(counts.map((row) => [row.milestoneId, row]));
  return rows.map((row) => toDto(row, byId.get(row.id) ?? { issues: 0, done: 0 }));
}

/** The milestones of a project the actor sees, in order. 404 for a project they do not see. */
export async function listMilestones(
  orm: Orm,
  actor: ClientActor,
  projectId: string,
): Promise<ProjectReadResult<MilestoneDto[]>> {
  if (!(await loadVisibleProject(orm, actor, projectId))) return refuse('not_found', 404);
  return { ok: true, value: await readMilestones(orm, actor, projectId) };
}

type MilestoneIds = { projectId: string; milestoneId: string };

async function viewOf({ tx, actor }: WriteContext, ids: MilestoneIds): Promise<MilestoneDto> {
  if (!(await loadVisibleProject(tx, actor, ids.projectId))) throw refusal('not_found', 404);
  const found = (await readMilestones(tx, actor, ids.projectId)).find(
    (m) => m.id === ids.milestoneId,
  );
  if (!found) throw refusal('not_found', 404);
  return found;
}

/**
 * The milestone with its project locked: the project is found from the milestone first, then locked, then the milestone is
 * read again under the lock (a milestone that went in between is 404). Never says whether the project exists.
 */
async function lockMilestone(context: WriteContext, milestoneId: string) {
  const { tx, actor } = context;
  if (!isUuid(milestoneId)) throw refusal('not_found', 404);
  const [found] = await tx
    .select({ projectId: projectMilestone.projectId })
    .from(projectMilestone)
    .where(
      and(
        eq(projectMilestone.workspaceId, actor.workspaceId),
        eq(projectMilestone.id, milestoneId),
      ),
    );
  if (!found) throw refusal('not_found', 404);
  const access = await lockProject(context, found.projectId, 'edit');
  const [row] = await tx
    .select()
    .from(projectMilestone)
    .where(
      and(
        eq(projectMilestone.workspaceId, actor.workspaceId),
        eq(projectMilestone.projectId, access.row.id),
        eq(projectMilestone.id, milestoneId),
      ),
    )
    .for('no key update');
  if (!row) throw refusal('not_found', 404);
  return { access, row };
}

/** Adds a milestone at the end of the project's list. */
export async function createMilestone(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  input: MilestoneCreateInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<MilestoneDto>> {
  const parsed = milestoneCreateInput.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  if (!isUuid(projectId)) return refuse('not_found', 404);
  const data = parsed.data;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'milestone.create', projectId, ...data } },
    async (context) => {
      const { tx, actor } = context;
      const { row } = await lockProject(context, projectId, 'edit');
      const [last] = await tx
        .select({ max: sql<number>`coalesce(max(${projectMilestone.sortOrder}), 0)` })
        .from(projectMilestone)
        .where(
          and(
            eq(projectMilestone.workspaceId, actor.workspaceId),
            eq(projectMilestone.projectId, row.id),
          ),
        );
      const [created] = await tx
        .insert(projectMilestone)
        .values({
          workspaceId: actor.workspaceId,
          projectId: row.id,
          name: data.name,
          description: data.description ?? '',
          targetDate: data.targetDate ?? null,
          sortOrder: (last?.max ?? 0) + 1,
          createdAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .returning({ id: projectMilestone.id });
      if (!created) throw new Error('milestone insert returned no row');
      await touchProject(tx, actor.workspaceId, row.id);
      await recordProjectChanged(tx, actor, row.id, { milestones: KEY_ONLY });
      return { projectId: row.id, milestoneId: created.id };
    },
    viewOf,
  );
}

/** Changes a milestone's name, description or date. A date outside the project's dates is allowed. */
export async function updateMilestone(
  orm: Orm,
  requested: ClientActor,
  milestoneId: string,
  patch: MilestoneUpdateInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  const parsed = milestoneUpdateInput.safeParse(patch);
  if (!parsed.success) return invalidInput(parsed.error);
  if (!isUuid(milestoneId)) return refuse('not_found', 404);
  const changes = parsed.data;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'milestone.update', milestoneId, changes } },
    async (context) => {
      const { tx, actor } = context;
      const { access, row } = await lockMilestone(context, milestoneId);
      const set: Partial<Pick<ProjectMilestoneRow, 'name' | 'description' | 'targetDate'>> = {};
      for (const field of ['name', 'description', 'targetDate'] as const) {
        const next = changes[field];
        if (next !== undefined && next !== row[field]) Object.assign(set, { [field]: next });
      }
      if (Object.keys(set).length > 0) {
        await tx
          .update(projectMilestone)
          .set({ ...set, updatedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(projectMilestone.workspaceId, actor.workspaceId),
              eq(projectMilestone.id, row.id),
            ),
          );
        await touchProject(tx, actor.workspaceId, access.row.id);
        await recordProjectChanged(tx, actor, access.row.id, { milestones: KEY_ONLY });
      }
      return { projectId: access.row.id };
    },
    nothingBut,
  );
}

/** Deletes a milestone. Its issues keep their project and lose the milestone. */
export async function deleteMilestone(
  orm: Orm,
  requested: ClientActor,
  milestoneId: string,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  if (!isUuid(milestoneId)) return refuse('not_found', 404);
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'milestone.delete', milestoneId } },
    async (context) => {
      const { tx, actor } = context;
      const { access, row } = await lockMilestone(context, milestoneId);
      await tx
        .delete(projectMilestone)
        .where(
          and(eq(projectMilestone.workspaceId, actor.workspaceId), eq(projectMilestone.id, row.id)),
        );
      await touchProject(tx, actor.workspaceId, access.row.id);
      await recordProjectChanged(tx, actor, access.row.id, { milestones: KEY_ONLY });
      return { projectId: access.row.id };
    },
    nothingBut,
  );
}

/**
 * Puts the listed milestones first, in the given order; milestones that are not listed follow in their old order. An id
 * that is not a milestone of this project is 422 `invalid_reference`.
 */
export async function reorderMilestones(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  orderedIds: string[],
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  const parsed = milestoneOrderInput.safeParse({ milestoneIds: orderedIds });
  if (!parsed.success) return invalidInput(parsed.error);
  if (!isUuid(projectId)) return refuse('not_found', 404);
  const wanted = parsed.data.milestoneIds;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'milestone.order', projectId, milestoneIds: wanted } },
    async (context) => {
      const { tx, actor } = context;
      const { row } = await lockProject(context, projectId, 'edit');
      const current = await tx
        .select({ id: projectMilestone.id })
        .from(projectMilestone)
        .where(
          and(
            eq(projectMilestone.workspaceId, actor.workspaceId),
            eq(projectMilestone.projectId, row.id),
          ),
        )
        .orderBy(
          asc(projectMilestone.sortOrder),
          asc(projectMilestone.createdAt),
          asc(projectMilestone.id),
        );
      const known = new Set(current.map((entry) => entry.id));
      if (wanted.some((id) => !known.has(id))) throw invalidReference('milestoneIds');
      const order = [
        ...wanted,
        ...current.map((entry) => entry.id).filter((id) => !wanted.includes(id)),
      ];
      const unchanged = order.every((id, index) => id === current[index]?.id);
      if (!unchanged) {
        const values = sql.join(
          order.map((id, index) => sql`(${id}::uuid, ${index + 1}::float8)`),
          sql`, `,
        );
        await tx.execute(sql`
          update project_milestone m set sort_order = v.ord, updated_at = clock_timestamp()
          from (values ${values}) as v(id, ord)
          where m.id = v.id and m.workspace_id = ${actor.workspaceId} and m.project_id = ${row.id}
            and m.sort_order is distinct from v.ord`);
        await touchProject(tx, actor.workspaceId, row.id);
        await recordProjectChanged(tx, actor, row.id, { milestones: KEY_ONLY });
      }
      return { projectId: row.id };
    },
    nothingBut,
  );
}
