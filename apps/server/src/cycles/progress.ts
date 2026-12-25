// How far each of several cycles is, in one pass (not one transaction per cycle, as `cycleStats` does for the charts of a
// single cycle). A cycle that is not completed counts its issues now, by the rule of the tick (archived and canceled
// issues are not in the scope); a completed one reads its last recorded day, so that its numbers cannot change after
// the rollover moved its unfinished issues to the next cycle (the same numbers as `cycleStats` summary).
import { cycleDay } from '@torch/shared/db/schema';
import { desc, inArray } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { CycleDto } from './service.ts';
import { aggregate } from './tick.ts';

export type CycleProgress = { total: number; done: number };

/** The progress of cycles the caller has already been allowed to see (the ids come from `listCycles` or `getCycle`). */
export async function cycleProgress(
  orm: Orm,
  cycles: readonly Pick<CycleDto, 'id' | 'state'>[],
): Promise<Map<string, CycleProgress>> {
  const out = new Map<string, CycleProgress>();
  if (cycles.length === 0) return out;
  const open = cycles.filter((entry) => entry.state !== 'completed').map((entry) => entry.id);
  const closed = cycles.filter((entry) => entry.state === 'completed').map((entry) => entry.id);
  return orm.transaction(
    async (tx) => {
      const live = await aggregate(tx, open);
      for (const id of open) {
        const counts = live.get(id);
        out.set(id, { total: counts?.scopeCount ?? 0, done: counts?.completedCount ?? 0 });
      }
      if (closed.length > 0) {
        const days = await tx
          .selectDistinctOn([cycleDay.cycleId], {
            cycleId: cycleDay.cycleId,
            scopeCount: cycleDay.scopeCount,
            completedCount: cycleDay.completedCount,
          })
          .from(cycleDay)
          .where(inArray(cycleDay.cycleId, closed))
          .orderBy(cycleDay.cycleId, desc(cycleDay.day));
        const last = new Map(days.map((row) => [row.cycleId, row]));
        for (const id of closed) {
          const row = last.get(id);
          out.set(id, { total: row?.scopeCount ?? 0, done: row?.completedCount ?? 0 });
        }
      }
      return out;
    },
    { accessMode: 'read only' },
  );
}
