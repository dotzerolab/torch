// The cycle calls of the REST API: list a team's cycles, read one with its stats, rename it, complete it early.
// Reading needs to see the team; renaming and completing need `canManageCycle` (anybody but a guest who sees it). A cycle
// of a team the actor cannot see answers exactly like one that does not exist (404).
import { cycle, team } from '@torch/shared/db/schema';
import { type Actor, canManageCycle, canSeeCycle, canSeeTeam } from '@torch/shared/permissions';
import type { CycleStats } from '@torch/shared/planning/cycle-stats';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { recordAudit } from '../audit/log.ts';
import type { Orm, Tx } from '../db.ts';
import { requestHashOf, withIdempotency } from '../mutations/idempotency.ts';
import { currentTxid } from '../mutations/txid.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { isUuid } from '../util/uuid.ts';
import { cycleStats } from './stats.ts';
import { completeCycleEarly } from './tick.ts';

export type CycleErrorCode =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'invalid_input'
  | 'cycle_not_active'
  | 'team_moving'
  | 'idempotency_key_reused';
export type CycleFailure = {
  ok: false;
  code: CycleErrorCode;
  status: 400 | 401 | 403 | 404 | 409 | 422;
};
export type CycleResult<T> = { ok: true; value: T; replayed?: true } | CycleFailure;

const refuse = (code: CycleErrorCode, status: CycleFailure['status']): CycleFailure => ({
  ok: false,
  code,
  status,
});

export type CycleState = 'active' | 'upcoming' | 'completed';
export type CycleDto = {
  id: string;
  teamId: string;
  number: number;
  name: string | null;
  startsAt: string;
  endsAt: string;
  startedAt: string | null;
  completedAt: string | null;
  state: CycleState;
};

const COMPLETED_LIMIT = 200;

function dto(row: typeof cycle.$inferSelect): CycleDto {
  return {
    id: row.id,
    teamId: row.teamId,
    number: row.number,
    name: row.name,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    state: row.completedAt ? 'completed' : row.startedAt ? 'active' : 'upcoming',
  };
}

const STATES: readonly CycleState[] = ['active', 'upcoming', 'completed'];
export const isCycleState = (value: string): value is CycleState =>
  (STATES as readonly string[]).includes(value);

/** The cycles of a team, oldest first; `completed` is the latest 200, `state` narrows the list. 404 for a team the actor cannot see. */
export async function listCycles(
  orm: Orm,
  actor: Actor,
  teamId: string,
  state?: CycleState,
): Promise<CycleResult<CycleDto[]>> {
  if (!isUuid(teamId)) return refuse('not_found', 404);
  return orm.transaction(
    async (tx) => {
      const now = await currentActor(tx, actor);
      if (!now) return refuse('forbidden', 403);
      const [access] = await tx
        .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
        .from(team)
        .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.id, teamId)));
      if (!access || !canSeeTeam(now, access)) return refuse('not_found', 404);
      const mine = and(eq(cycle.workspaceId, actor.workspaceId), eq(cycle.teamId, teamId));
      const open =
        state === 'completed'
          ? []
          : await tx
              .select()
              .from(cycle)
              .where(
                and(
                  mine,
                  isNull(cycle.completedAt),
                  state === 'active'
                    ? isNotNull(cycle.startedAt)
                    : state === 'upcoming'
                      ? isNull(cycle.startedAt)
                      : undefined,
                ),
              );
      const done =
        state === 'active' || state === 'upcoming'
          ? []
          : await tx
              .select()
              .from(cycle)
              .where(and(mine, isNotNull(cycle.completedAt)))
              .orderBy(desc(cycle.number))
              .limit(COMPLETED_LIMIT);
      const value = [...open, ...done].sort((a, b) => a.number - b.number).map(dto);
      return { ok: true as const, value };
    },
    { accessMode: 'read only' },
  );
}

/** One cycle with its stats; 404 for a cycle of a team the actor cannot see. */
export async function getCycle(
  orm: Orm,
  actor: Actor,
  cycleId: string,
  opts: { now?: Date } = {},
): Promise<CycleResult<{ cycle: CycleDto; stats: CycleStats }>> {
  if (!isUuid(cycleId)) return refuse('not_found', 404);
  const stats = await cycleStats(orm, actor, cycleId, opts);
  if (!stats.ok) return stats.status === 403 ? refuse('forbidden', 403) : refuse('not_found', 404);
  const [row] = await orm
    .select()
    .from(cycle)
    .where(and(eq(cycle.workspaceId, actor.workspaceId), eq(cycle.id, cycleId)));
  if (!row) return refuse('not_found', 404);
  return { ok: true, value: { cycle: dto(row), stats: stats.value } };
}

/** The cycle and what the actor may do with it, or the refusal: 404 when the team is hidden, 403 for a guest. */
async function manageable(
  tx: Tx,
  actor: Actor,
  cycleId: string,
): Promise<{ failure: CycleFailure } | { cycle: typeof cycle.$inferSelect }> {
  const now = await currentActor(tx, actor);
  if (!now) return { failure: refuse('forbidden', 403) };
  const [row] = await tx
    .select({ c: cycle, private: team.private })
    .from(cycle)
    .innerJoin(team, and(eq(team.workspaceId, cycle.workspaceId), eq(team.id, cycle.teamId)))
    .where(and(eq(cycle.workspaceId, actor.workspaceId), eq(cycle.id, cycleId)));
  if (!row) return { failure: refuse('not_found', 404) };
  const access = { id: row.c.teamId, workspaceId: row.c.workspaceId, private: row.private };
  if (!canSeeCycle(now, access)) return { failure: refuse('not_found', 404) };
  if (!canManageCycle(now, access)) return { failure: refuse('forbidden', 403) };
  return { cycle: row.c };
}

/** Renames a cycle (1-80 characters after trimming). A blank name is 400; there is no way back to "no name". */
export async function renameCycle(
  orm: Orm,
  actor: Actor,
  cycleId: string,
  input: { name: string },
): Promise<CycleResult<{ txid: number }>> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > 80) return refuse('invalid_input', 400);
  if (!isUuid(cycleId)) return refuse('not_found', 404);
  return orm.transaction(async (tx) => {
    const found = await manageable(tx, actor, cycleId);
    if ('failure' in found) return found.failure;
    if (found.cycle.name !== name) {
      await tx.update(cycle).set({ name }).where(eq(cycle.id, cycleId));
    }
    return { ok: true as const, value: { txid: await currentTxid(tx) } };
  });
}

class Refused extends Error {
  readonly failure: CycleFailure;
  constructor(failure: CycleFailure) {
    super(failure.code);
    this.failure = failure;
  }
}

/**
 * Ends the active cycle now: it closes at this instant, its unfinished issues move to the next cycle, and the next cycle
 * starts at this same instant (it keeps its own end). The second call, and one that races the scheduler, is 409
 * `cycle_not_active`: nothing is written twice. Audited; takes an `Idempotency-Key`.
 */
export async function completeCycle(
  orm: Orm,
  actor: Actor,
  cycleId: string,
  opts: { now?: Date; idempotencyKey?: string } = {},
): Promise<CycleResult<{ txid: number }>> {
  if (!isUuid(cycleId)) return refuse('not_found', 404);
  const now = opts.now ?? new Date();
  try {
    return await orm.transaction(async (tx) => {
      const found = await manageable(tx, actor, cycleId);
      if ('failure' in found) throw new Refused(found.failure);
      const owner = { workspaceId: actor.workspaceId, memberId: actor.memberId };
      let fresh: { txid: number } | undefined;
      const stored = await withIdempotency<{ txid: number }>(
        tx,
        owner,
        opts.idempotencyKey,
        requestHashOf({ op: 'cycle.complete', cycleId }),
        async () => {
          const done = await completeCycleEarly(tx, found.cycle.teamId, cycleId, now);
          if (done.status === 'team_moving') throw new Refused(refuse('team_moving', 409));
          if (done.status !== 'done') throw new Refused(refuse('cycle_not_active', 409));
          await recordAudit(tx, {
            workspaceId: actor.workspaceId,
            actorMemberId: actor.memberId,
            action: 'cycle.completed_early',
            targetType: 'cycle',
            targetId: cycleId,
            metadata: { number: done.number, rolledOver: done.counts.rolledOver },
          });
          fresh = { txid: await currentTxid(tx) };
          return { status: 200, body: fresh };
        },
      );
      if (stored.replayed) {
        return { ok: true as const, value: stored.body, replayed: true as const };
      }
      return { ok: true as const, value: fresh ?? stored.body };
    });
  } catch (error) {
    if (error instanceof Refused) return error.failure;
    const refusal = error as { error?: { code?: string; status?: number } };
    if (refusal.error?.code === 'idempotency_key_reused')
      return refuse('idempotency_key_reused', 422);
    throw error;
  }
}
