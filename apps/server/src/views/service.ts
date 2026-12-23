// Saved views (spec section 9, P1f): a named filter and display of the issues of one team. Not synced: the screens read
// them over REST. A personal view (`shared` false) belongs to its owner alone; a shared view is read by everyone who sees
// the team and edited by its owner or an owner/admin. Who may do what is decided by the shared permission module
// (`canSeeView`, `canCreateView`, `canEditView`, `canDeleteView`); this file adds the lookups and the answers: a team or a view the actor
// cannot see is 404, one they see but may not change is 403.
import { type SavedViewRow, savedView, team } from '@torch/shared/db/schema';
import {
  canCreateView,
  canDeleteView,
  canEditView,
  canSeeTeam,
  canSeeView,
  type TeamAccess,
} from '@torch/shared/permissions';
import {
  MAX_VIEWS_PER_MEMBER_PER_TEAM,
  type SavedViewDto,
  savedViewInput,
  savedViewUpdateInput,
  type ViewDisplay,
  type ViewFilter,
} from '@torch/shared/views';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { visibleTeam } from '../issues/references.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { type ClientActor, withClientOf } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';

export type ViewResult<T> = { ok: true; value: T } | Failure;

/** The row as the API sends it. A view always has a team in P1 (the column stays nullable for later). */
export const toViewDto = (row: SavedViewRow & { teamId: string }): SavedViewDto => ({
  id: row.id,
  teamId: row.teamId,
  ownerId: row.ownerId,
  name: row.name,
  filters: row.filters as ViewFilter,
  display: row.display as ViewDisplay,
  shared: row.shared,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The actor as the database says now, or the 401 for a member who is gone. */
async function freshActor(tx: Tx, requested: ClientActor): Promise<ClientActor | Failure> {
  const fresh = await currentActor(tx, requested);
  return fresh ? withClientOf(fresh, requested) : refuse('unauthenticated', 401);
}

const hasTeam = (row: SavedViewRow): row is SavedViewRow & { teamId: string } =>
  row.teamId !== null;

/**
 * The views the actor may read: the personal ones they own and the shared ones, of the teams they can see. With `teamId`
 * only that team's (a team they cannot see is 404). Their own personal views come first, then the shared ones, each by name.
 */
export async function listViews(
  orm: Orm,
  requested: ClientActor,
  options: { teamId?: string } = {},
): Promise<ViewResult<SavedViewDto[]>> {
  if (options.teamId !== undefined && !isUuid(options.teamId)) return refuse('not_found', 404);
  return orm.transaction(async (tx) => {
    const actor = await freshActor(tx, requested);
    if ('ok' in actor) return actor;
    let teamIds: string[];
    if (options.teamId !== undefined) {
      if (!(await visibleTeam(tx, actor, options.teamId))) return refuse('not_found', 404);
      teamIds = [options.teamId];
    } else {
      const teams = await tx
        .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
        .from(team)
        .where(eq(team.workspaceId, actor.workspaceId));
      teamIds = teams.filter((access) => canSeeTeam(actor, access)).map((access) => access.id);
    }
    if (teamIds.length === 0) return { ok: true as const, value: [] };
    const rows = await tx
      .select()
      .from(savedView)
      .where(
        and(
          eq(savedView.workspaceId, actor.workspaceId),
          inArray(savedView.teamId, teamIds),
          or(eq(savedView.shared, true), eq(savedView.ownerId, actor.memberId)),
        ),
      )
      .orderBy(
        // Personal first (shared false sorts before true), then by name; the id keeps equal names in a stable order.
        asc(savedView.shared),
        asc(sql`lower(${savedView.name})`),
        asc(savedView.name),
        asc(savedView.id),
      );
    return { ok: true as const, value: rows.filter(hasTeam).map(toViewDto) };
  });
}

export async function createView(
  orm: Orm,
  requested: ClientActor,
  input: unknown,
): Promise<ViewResult<SavedViewDto>> {
  const parsed = savedViewInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400, invalidMessage(parsed.error.issues));
  const data = parsed.data;
  return orm.transaction(async (tx) => {
    const actor = await freshActor(tx, requested);
    if ('ok' in actor) return actor;
    const access = await visibleTeam(tx, actor, data.teamId);
    if (!access) return refuse('not_found', 404);
    if (!canCreateView(actor, access, data.shared)) return refuse('forbidden', 403);
    // Two creates of one person in one team count one after the other, so the count below is the count the insert adds to.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`saved-views:${actor.memberId}:${access.id}`}, 0))`,
    );
    const [{ total } = { total: 0 }] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(savedView)
      .where(
        and(
          eq(savedView.workspaceId, actor.workspaceId),
          eq(savedView.teamId, access.id),
          eq(savedView.ownerId, actor.memberId),
        ),
      );
    if (total >= MAX_VIEWS_PER_MEMBER_PER_TEAM) return refuse('view_limit', 409);
    const [row] = await tx
      .insert(savedView)
      .values({
        workspaceId: actor.workspaceId,
        teamId: access.id,
        ownerId: actor.memberId,
        name: data.name,
        filters: data.filters,
        display: data.display,
        shared: data.shared,
      })
      .returning();
    if (!row || !hasTeam(row)) throw new Error('saved view insert returned no row');
    return { ok: true as const, value: toViewDto(row) };
  });
}

/** A readable first problem of a rejected body, the way the other routes word it. */
function invalidMessage(issues: readonly { path: PropertyKey[]; message: string }[]) {
  const first = issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return { message: `${where}${first?.message ?? 'The request is not valid.'}` };
}

/** The view under a row lock, the team access it is judged by, and the actor as of now; 404 where the view or its team is not visible. */
async function lockVisible(tx: Tx, requested: ClientActor, viewId: string) {
  const actor = await freshActor(tx, requested);
  if ('ok' in actor) return { refusal: actor };
  const [row] = await tx
    .select()
    .from(savedView)
    .where(and(eq(savedView.workspaceId, actor.workspaceId), eq(savedView.id, viewId)))
    .for('update');
  if (!row?.teamId) return { refusal: refuse('not_found', 404) };
  const access: TeamAccess | null = await visibleTeam(tx, actor, row.teamId);
  if (!access || !canSeeView(actor, access, row)) return { refusal: refuse('not_found', 404) };
  return { row: row as SavedViewRow & { teamId: string }, actor, access };
}

export async function updateView(
  orm: Orm,
  requested: ClientActor,
  viewId: string,
  input: unknown,
): Promise<ViewResult<SavedViewDto>> {
  const parsed = savedViewUpdateInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400, invalidMessage(parsed.error.issues));
  const changes = parsed.data;
  if (!isUuid(viewId)) return refuse('not_found', 404);
  return orm.transaction(async (tx) => {
    const locked = await lockVisible(tx, requested, viewId);
    if (locked.refusal) return locked.refusal;
    const { row, actor, access } = locked;
    // Judged by the view as it will be: a guest owner may take a shared view to personal (and edit it in the same
    // change), not change it while it stays the team's.
    const becomes = { ownerId: row.ownerId, shared: changes.shared ?? row.shared };
    if (!canDeleteView(actor, access, row) || !canEditView(actor, access, becomes)) {
      return refuse('forbidden', 403);
    }
    if (changes.shared !== undefined && changes.shared !== row.shared) {
      // Whether a view is shared is its owner's choice: an admin who edits a shared view keeps it shared, and a guest
      // cannot hand a view to the team.
      if (row.ownerId !== actor.memberId) return refuse('forbidden', 403);
      if (!canCreateView(actor, access, changes.shared)) return refuse('forbidden', 403);
    }
    const set: Partial<typeof savedView.$inferInsert> = { updatedAt: new Date() };
    if (changes.name !== undefined) set.name = changes.name;
    if (changes.filters !== undefined) set.filters = changes.filters;
    if (changes.display !== undefined) set.display = changes.display;
    if (changes.shared !== undefined) set.shared = changes.shared;
    const [after] = await tx
      .update(savedView)
      .set(set)
      .where(and(eq(savedView.id, viewId), eq(savedView.workspaceId, actor.workspaceId)))
      .returning();
    if (!after || !hasTeam(after)) throw new Error('saved view update returned no row');
    return { ok: true as const, value: toViewDto(after) };
  });
}

export async function deleteView(
  orm: Orm,
  requested: ClientActor,
  viewId: string,
): Promise<ViewResult<{ id: string }>> {
  if (!isUuid(viewId)) return refuse('not_found', 404);
  return orm.transaction(async (tx) => {
    const locked = await lockVisible(tx, requested, viewId);
    if (locked.refusal) return locked.refusal;
    const { row, actor, access } = locked;
    if (!canDeleteView(actor, access, row)) return refuse('forbidden', 403);
    await tx
      .delete(savedView)
      .where(and(eq(savedView.id, viewId), eq(savedView.workspaceId, actor.workspaceId)));
    return { ok: true as const, value: { id: viewId } };
  });
}
