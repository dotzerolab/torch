// Status updates on a project (a health and a text). Posting and editing need the right to edit the project; deleting
// needs only to see it, as the author or an owner or admin (`canDeleteProjectUpdate`). The project row is locked first
// and `project.health` / `health_at` are set under that lock from the newest update that is not deleted, in the same
// transaction as the change: they are never out of step with the list. A deleted update stays as a tombstone (blank body).
import { type ProjectRow, type ProjectUpdateRow, projectUpdate } from '@torch/shared/db/schema';
import {
  canDeleteProjectUpdate,
  canEditProjectUpdate,
  canPostProjectUpdate,
} from '@torch/shared/permissions';
import {
  type ProjectUpdateEditInput,
  type ProjectUpdatePostInput,
  projectUpdateEditInput,
  projectUpdatePostInput,
} from '@torch/shared/planning/projects';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { refusal } from '../issues/errors.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import type { ProjectUpdateDto } from './dto.ts';
import { recordProjectChanged, recordProjectUpdatePosted } from './events.ts';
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
import { loadVisibleProject, memberVisible } from './visible.ts';

type Db = Orm | Tx;

export const DEFAULT_UPDATES_LIMIT = 50;
export const MAX_UPDATES_LIMIT = 100;

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const encodeCursor = (stamp: string, id: string) =>
  Buffer.from(`${stamp}|${id}`, 'utf8').toString('base64url');

function decodeCursor(cursor: string): { stamp: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  const [stamp, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !stamp || !id || !STAMP.test(stamp) || !isUuid(id)) return null;
  return { stamp, id };
}

function invalidInput(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): Failure {
  const first = error.issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return refuse('invalid_input', 400, { message: `${where}${first?.message ?? ''}` });
}

const toDto = (row: ProjectUpdateRow, authorVisible: boolean): ProjectUpdateDto => ({
  id: row.id,
  projectId: row.projectId,
  authorId: authorVisible ? row.authorId : null,
  health: row.health,
  body: row.deletedAt ? '' : row.body,
  createdAt: row.createdAt.toISOString(),
  editedAt: row.editedAt?.toISOString() ?? null,
  deletedAt: row.deletedAt?.toISOString() ?? null,
});

/** Updates of one project, newest first, with whether the reader may see each author. One statement. */
async function readUpdates(
  db: Db,
  actor: ClientActor,
  projectId: string,
  opts: { id?: string; limit?: number; cursor?: { stamp: string; id: string } },
): Promise<{ dto: ProjectUpdateDto; stamp: string }[]> {
  const rows = await db
    .select({
      row: projectUpdate,
      authorVisible: sql<boolean>`${memberVisible(actor, projectUpdate.authorId)}`,
      stamp: sql<string>`to_char(${projectUpdate.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(projectUpdate)
    .where(
      and(
        eq(projectUpdate.workspaceId, actor.workspaceId),
        eq(projectUpdate.projectId, projectId),
        opts.id ? eq(projectUpdate.id, opts.id) : undefined,
        opts.cursor
          ? sql`(${projectUpdate.createdAt}, ${projectUpdate.id}) < (${opts.cursor.stamp}::timestamptz, ${opts.cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(projectUpdate.createdAt), desc(projectUpdate.id))
    .limit(opts.limit ?? 1);
  return rows.map((entry) => ({
    dto: toDto(entry.row, entry.authorVisible === true),
    stamp: entry.stamp,
  }));
}

/** The updates of a project the actor sees, newest first (default 50, at most 100). Tombstones are listed with a blank body. */
export async function listUpdates(
  orm: Orm,
  actor: ClientActor,
  projectId: string,
  q: { cursor?: string; limit?: number },
): Promise<ProjectReadResult<{ updates: ProjectUpdateDto[]; nextCursor: string | null }>> {
  const limit = q.limit ?? DEFAULT_UPDATES_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_UPDATES_LIMIT) {
    return refuse('invalid_input', 400, {
      message: `limit must be an integer from 1 to ${MAX_UPDATES_LIMIT}.`,
    });
  }
  const cursor = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
  if (q.cursor !== undefined && !cursor) {
    return refuse('invalid_input', 400, { message: 'cursor is not valid.' });
  }
  if (!(await loadVisibleProject(orm, actor, projectId))) return refuse('not_found', 404);
  const found = await readUpdates(orm, actor, projectId, {
    limit: limit + 1,
    ...(cursor ? { cursor } : {}),
  });
  const page = found.slice(0, limit);
  const last = page.at(-1);
  return {
    ok: true,
    value: {
      updates: page.map((entry) => entry.dto),
      nextCursor: found.length > limit && last ? encodeCursor(last.stamp, last.dto.id) : null,
    },
  };
}

/**
 * The newest update that is not deleted of each of these projects, in one statement. The caller passes ids of projects the
 * actor sees (it has just read them); a project without an update is not in the map.
 */
export async function latestUpdates(
  orm: Orm,
  actor: ClientActor,
  projectIds: readonly string[],
): Promise<Map<string, ProjectUpdateDto>> {
  const wanted = projectIds.filter(isUuid);
  if (wanted.length === 0) return new Map();
  const rows = await orm
    .selectDistinctOn([projectUpdate.projectId], {
      row: projectUpdate,
      authorVisible: sql<boolean>`${memberVisible(actor, projectUpdate.authorId)}`,
    })
    .from(projectUpdate)
    .where(
      and(
        eq(projectUpdate.workspaceId, actor.workspaceId),
        inArray(projectUpdate.projectId, [...wanted]),
        sql`${projectUpdate.deletedAt} is null`,
      ),
    )
    .orderBy(projectUpdate.projectId, desc(projectUpdate.createdAt), desc(projectUpdate.id));
  return new Map(
    rows.map((entry) => [entry.row.projectId, toDto(entry.row, entry.authorVisible === true)]),
  );
}

type UpdateIds = { projectId: string; updateId: string };

async function viewOf({ tx, actor }: WriteContext, ids: UpdateIds): Promise<ProjectUpdateDto> {
  if (!(await loadVisibleProject(tx, actor, ids.projectId))) throw refusal('not_found', 404);
  const [found] = await readUpdates(tx, actor, ids.projectId, { id: ids.updateId });
  if (!found) throw refusal('not_found', 404);
  return found.dto;
}

/**
 * Sets the project's health from the newest update that is not deleted, or clears it. Called with the project row locked.
 * Deleted updates keep their `health` column but never count.
 */
async function syncHealth(
  tx: Tx,
  workspaceId: string,
  projectId: string,
): Promise<ProjectRow['health']> {
  const [newest] = await tx
    .select({ health: projectUpdate.health, createdAt: projectUpdate.createdAt })
    .from(projectUpdate)
    .where(
      and(
        eq(projectUpdate.workspaceId, workspaceId),
        eq(projectUpdate.projectId, projectId),
        sql`${projectUpdate.deletedAt} is null`,
      ),
    )
    .orderBy(desc(projectUpdate.createdAt), desc(projectUpdate.id))
    .limit(1);
  await touchProject(tx, workspaceId, projectId, {
    health: newest?.health ?? null,
    healthAt: newest?.createdAt ?? null,
  });
  return newest?.health ?? null;
}

/** Writes `project.updated` for a health that an edit or a delete moved. */
async function recordHealthMoved(
  { tx, actor }: WriteContext,
  projectId: string,
  before: ProjectRow['health'],
  after: ProjectRow['health'],
) {
  if (before !== after) {
    await recordProjectChanged(tx, actor, projectId, { health: { from: before, to: after } });
  }
}

/** The update with its project locked (found from the update first, then locked, then read again under the lock). */
async function lockUpdate(context: WriteContext, updateId: string) {
  const { tx, actor } = context;
  if (!isUuid(updateId)) throw refusal('not_found', 404);
  const [found] = await tx
    .select({ projectId: projectUpdate.projectId })
    .from(projectUpdate)
    .where(and(eq(projectUpdate.workspaceId, actor.workspaceId), eq(projectUpdate.id, updateId)));
  if (!found) throw refusal('not_found', 404);
  const access = await lockProject(context, found.projectId, 'see');
  const [row] = await tx
    .select()
    .from(projectUpdate)
    .where(
      and(
        eq(projectUpdate.workspaceId, actor.workspaceId),
        eq(projectUpdate.projectId, access.row.id),
        eq(projectUpdate.id, updateId),
      ),
    )
    .for('no key update');
  if (!row) throw refusal('not_found', 404);
  return { access, row };
}

/** Posts an update and makes its health the project's health. A guest, or a person who does not see every team, cannot (403). */
export async function postUpdate(
  orm: Orm,
  requested: ClientActor,
  projectId: string,
  input: ProjectUpdatePostInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<ProjectUpdateDto>> {
  const parsed = projectUpdatePostInput.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  if (!isUuid(projectId)) return refuse('not_found', 404);
  const data = parsed.data;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'update.post', projectId, ...data } },
    async (context) => {
      const { tx, actor } = context;
      const { row, teams } = await lockProject(context, projectId, 'see');
      if (!canPostProjectUpdate(actor, teams)) throw refusal('forbidden', 403);
      const [created] = await tx
        .insert(projectUpdate)
        .values({
          workspaceId: actor.workspaceId,
          projectId: row.id,
          authorId: actor.memberId,
          health: data.health,
          body: data.body,
          createdAt: sql`clock_timestamp()`,
        })
        .returning({ id: projectUpdate.id });
      if (!created) throw new Error('project update insert returned no row');
      await syncHealth(tx, actor.workspaceId, row.id);
      await recordProjectUpdatePosted(tx, actor, row.id, {
        updateId: created.id,
        health: data.health,
      });
      return { projectId: row.id, updateId: created.id };
    },
    viewOf,
  );
}

/** Changes the health or the text of one's own update. A change that changes nothing writes nothing. */
export async function editUpdate(
  orm: Orm,
  requested: ClientActor,
  updateId: string,
  patch: ProjectUpdateEditInput,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  const parsed = projectUpdateEditInput.safeParse(patch);
  if (!parsed.success) return invalidInput(parsed.error);
  if (!isUuid(updateId)) return refuse('not_found', 404);
  const changes = parsed.data;
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'update.edit', updateId, changes } },
    async (context) => {
      const { tx, actor } = context;
      const { access, row } = await lockUpdate(context, updateId);
      if (row.deletedAt) throw refusal('not_found', 404);
      if (!canEditProjectUpdate(actor, access.teams, row)) throw refusal('forbidden', 403);
      const health = changes.health ?? row.health;
      const body = changes.body ?? row.body;
      if (health !== row.health || body !== row.body) {
        await tx
          .update(projectUpdate)
          .set({ health, body, editedAt: sql`clock_timestamp()` })
          .where(
            and(eq(projectUpdate.workspaceId, actor.workspaceId), eq(projectUpdate.id, row.id)),
          );
        const after = await syncHealth(tx, actor.workspaceId, access.row.id);
        await recordHealthMoved(context, access.row.id, access.row.health, after);
      }
      return { projectId: access.row.id };
    },
    nothingBut,
  );
}

/** Deletes an update: the author, or an owner or admin, for a project they see. The row stays with a blank body. Twice changes nothing. */
export async function deleteUpdate(
  orm: Orm,
  requested: ClientActor,
  updateId: string,
  opts: WriteOptions = {},
): Promise<ProjectResult<null>> {
  if (!isUuid(updateId)) return refuse('not_found', 404);
  return projectChange(
    orm,
    requested,
    { ...opts, request: { op: 'update.delete', updateId } },
    async (context) => {
      const { tx, actor } = context;
      const { access, row } = await lockUpdate(context, updateId);
      if (!canDeleteProjectUpdate(actor, access.teams, row)) throw refusal('forbidden', 403);
      if (!row.deletedAt) {
        await tx
          .update(projectUpdate)
          .set({ body: '', deletedAt: sql`clock_timestamp()` })
          .where(
            and(eq(projectUpdate.workspaceId, actor.workspaceId), eq(projectUpdate.id, row.id)),
          );
        const after = await syncHealth(tx, actor.workspaceId, access.row.id);
        await recordHealthMoved(context, access.row.id, access.row.health, after);
      }
      return { projectId: access.row.id };
    },
    nothingBut,
  );
}
