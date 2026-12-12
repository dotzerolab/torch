// What the issue screens know about a team's cycles: which phase one is in, which ones an issue may be put in, and what
// one is called. Pure: the cycles come from the team's snapshot, the phase from what the scheduler stamped on them.
import type { SyncedCycle } from '../../sync/collections.ts';

export type CycleLike = Pick<
  SyncedCycle,
  'id' | 'number' | 'name' | 'starts_at' | 'started_at' | 'completed_at'
>;
export type CyclePhase = 'active' | 'upcoming' | 'completed';

export function cyclePhase(cycle: Pick<CycleLike, 'started_at' | 'completed_at'>): CyclePhase {
  if (cycle.completed_at !== null) return 'completed';
  return cycle.started_at !== null ? 'active' : 'upcoming';
}

const PHASE_ORDER: Record<CyclePhase, number> = { active: 0, upcoming: 1, completed: 2 };

/** Active first, then upcoming by start, then completed, the most recent first: the order a group list shows them in. */
export function compareCycles(a: CycleLike, b: CycleLike): number {
  const phases = PHASE_ORDER[cyclePhase(a)] - PHASE_ORDER[cyclePhase(b)];
  if (phases !== 0) return phases;
  const byStart = a.starts_at < b.starts_at ? -1 : a.starts_at > b.starts_at ? 1 : 0;
  return cyclePhase(a) === 'completed' ? -byStart : byStart;
}

/** The cycles an issue can be put in: the active one and the upcoming ones, never a completed one. */
export function pickableCycles<C extends CycleLike>(cycles: readonly C[]): C[] {
  return cycles.filter((cycle) => cyclePhase(cycle) !== 'completed').sort(compareCycles);
}

/** The name of a cycle, or "Cycle <number>" when nobody named it. */
export function cycleName(
  cycle: Pick<CycleLike, 'name' | 'number'>,
  t: (key: string, vars?: Record<string, string>) => string,
): string {
  return cycle.name ?? t('cycle.name', { number: String(cycle.number) });
}
