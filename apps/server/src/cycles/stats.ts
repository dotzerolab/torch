// The numbers behind the cycle charts. The days come from `cycle_day` (written by the tick, snapshots that never change)
// plus today, read live while the cycle runs; the scope is the one the tick records (archived and canceled issues are not
// in it). The unit is points when any issue has an estimate, counted over the recorded days for a closed cycle so that
// its series cannot change later. A cycle of a team the actor cannot see is 404, like one that does not exist.
import {
  cycle,
  cycleDay,
  issue,
  issueActivity,
  team,
  workflowState,
} from '@torch/shared/db/schema';
import { type Actor, canSeeCycle } from '@torch/shared/permissions';
import { localDay } from '@torch/shared/planning/calendar';
import type { CycleStats, CycleStatsDay } from '@torch/shared/planning/cycle-stats';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { refuse, succeed } from '../util/refusal.ts';
import type { ServiceResult } from '../util/result.ts';
import { isUuid } from '../util/uuid.ts';
import { aggregate } from './tick.ts';

export type { CycleStats };

export async function cycleStats(
  orm: Orm,
  actor: Actor,
  cycleId: string,
  opts: { now?: Date } = {},
): Promise<ServiceResult<CycleStats>> {
  if (!isUuid(cycleId)) return refuse('not_found', 404);
  const now = opts.now ?? new Date();
  return orm.transaction(
    async (tx) => {
      const current = await currentActor(tx, actor);
      if (!current) return refuse('forbidden', 403);
      const [row] = await tx
        .select({ c: cycle, private: team.private })
        .from(cycle)
        .innerJoin(team, and(eq(team.workspaceId, cycle.workspaceId), eq(team.id, cycle.teamId)))
        .where(and(eq(cycle.workspaceId, actor.workspaceId), eq(cycle.id, cycleId)));
      if (!row) return refuse('not_found', 404);
      const c = row.c;
      if (
        !canSeeCycle(current, { id: c.teamId, workspaceId: c.workspaceId, private: row.private })
      ) {
        return refuse('not_found', 404);
      }

      const recorded = await tx
        .select()
        .from(cycleDay)
        .where(eq(cycleDay.cycleId, c.id))
        .orderBy(asc(cycleDay.day));
      const live = (await aggregate(tx, [c.id])).get(c.id) ?? {
        scopeCount: 0,
        scopePoints: 0,
        completedCount: 0,
        completedPoints: 0,
      };

      // Today, while the cycle runs and its last day has not been recorded.
      const running = c.completedAt === null && c.startedAt !== null;
      const today = localDay(now, c.timezone);
      const todayRow =
        running && !recorded.some((d) => d.day === today) ? { ...live, day: today } : undefined;
      const rows = todayRow ? [...recorded, todayRow] : recorded;

      const unit =
        recorded.some((d) => d.scopePoints > 0) || (running && live.scopePoints > 0)
          ? 'points'
          : 'count';
      const days: CycleStatsDay[] = rows.map((d) => ({
        day: d.day,
        scope: unit === 'points' ? d.scopePoints : d.scopeCount,
        completed: unit === 'points' ? d.completedPoints : d.completedCount,
        scopeCount: d.scopeCount,
        completedCount: d.completedCount,
      }));

      // The summary counts issues, whatever the unit of the series. What the cycle holds at the end: today's live row while it runs, the last recorded day once it is closed.
      const last = rows.at(-1);
      const scopeNow = last ? last.scopeCount : 0;
      const completedNow = last ? last.completedCount : 0;

      const moves = await tx
        .select({
          issueId: issueActivity.issueId,
          client: issueActivity.client,
          inbound: sql<boolean>`${issueActivity.toValue} = to_jsonb(${c.id}::text)`,
          after: c.startedAt ? gt(issueActivity.createdAt, c.startedAt) : sql<boolean>`false`,
        })
        .from(issueActivity)
        .where(
          and(
            eq(issueActivity.workspaceId, c.workspaceId),
            eq(issueActivity.teamId, c.teamId),
            eq(issueActivity.field, 'cycleId'),
            eq(issueActivity.type, 'issue.field_changed'),
            sql`(${issueActivity.toValue} = to_jsonb(${c.id}::text) or ${issueActivity.fromValue} = to_jsonb(${c.id}::text))`,
          ),
        );
      const distinct = (pick: (m: (typeof moves)[number]) => boolean) =>
        new Set(moves.filter(pick).map((m) => m.issueId)).size;
      const added = distinct((m) => m.client !== 'system' && m.inbound && Boolean(m.after));
      const removed = distinct((m) => m.client !== 'system' && !m.inbound && Boolean(m.after));
      const rolledOverIn = distinct((m) => m.client === 'system' && m.inbound);
      const rolledOverOut = distinct((m) => m.client === 'system' && !m.inbound);

      const byState = await tx
        .select({
          stateType: workflowState.type,
          count: sql<number>`count(*)::int`,
          points: sql<number>`coalesce(sum(${issue.estimate}), 0)::int`,
        })
        .from(issue)
        .innerJoin(workflowState, eq(workflowState.id, issue.stateId))
        .where(and(eq(issue.cycleId, c.id), isNull(issue.archivedAt)))
        .groupBy(workflowState.type)
        .orderBy(asc(workflowState.type));

      return succeed({
        cycleId: c.id,
        unit,
        days,
        summary: {
          scopeAtStart: Math.max(0, scopeNow - added + removed),
          added,
          removed,
          completed: completedNow,
          rolledOverIn,
          rolledOverOut,
          remaining: scopeNow - completedNow,
        },
        byState: byState.map((s) => ({ stateType: s.stateType, count: s.count, points: s.points })),
      });
    },
    { accessMode: 'read only' },
  );
}
