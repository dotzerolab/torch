// The cycle planner: given a team's settings, its cycle rows and the time, what must happen now. Pure: no clock, no
// database. The scheduler (`tick.ts`) applies the plan; planning what was just applied, at the same instant, is empty.
//
// Rules (docs/cycles.md): cycles are contiguous; a cycle closes once its end has passed, whether or not it ever started;
// the cycle whose window contains `now` is the active one; `upcoming` unstarted cycles are kept after it. A disabled team
// only closes. A cycle is never removed: a smaller `upcoming` or a changed setting only moves the windows of the cycles
// that have not started.
import { type CycleSettings, cycleWindows, firstCycleStart } from '@torch/shared/planning/calendar';

export type CycleLike = {
  id: string;
  number: number;
  startsAt: Date;
  endsAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
};

export type TeamCycleSettings = CycleSettings & { enabled: boolean; upcoming: number };

export type CycleWindow = { startsAt: Date; endsAt: Date };

export type CyclePlan = {
  /** Cycles to start: the open cycle whose window contains `now` and has not started. */
  start: string[];
  /** Cycles to close, oldest first: unclosed and ended. */
  close: string[];
  /** Windows to insert, oldest first (numbers follow the existing ones). A window that already contains `now` starts at once. */
  create: CycleWindow[];
  /** The cycles that have not started no longer match the settings: move them to `rebuiltUpcoming`. */
  rebuildUpcoming: boolean;
};

/** A safety bound on the walk over missed windows (a 1-week cycle and a 100-year outage). */
const MAX_WALK = 6_000;

const t = (d: Date) => d.getTime();
const byStart = (a: CycleLike, b: CycleLike) => t(a.startsAt) - t(b.startsAt);

type Analysis = {
  closing: CycleLike[];
  active: CycleLike | undefined;
  future: CycleLike[];
  /** A window that has to be created and contains `now` (only after an outage that outlived every planned cycle). */
  current: CycleWindow | undefined;
  /** The windows the unstarted cycles after the active one must have, in order, as many as are needed. */
  chain: CycleWindow[];
  /** How many unstarted cycles must follow the active one (or the first one, when no cycle is active). */
  wanted: number;
};

function analyse(
  settings: TeamCycleSettings,
  cycles: readonly CycleLike[],
  now: Date,
): Analysis | undefined {
  const sorted = [...cycles].sort(byStart);
  const closing = sorted.filter((c) => !c.completedAt && t(c.endsAt) <= t(now));
  closing.sort((a, b) => t(a.endsAt) - t(b.endsAt));
  const open = sorted.filter((c) => !c.completedAt && t(c.endsAt) > t(now));
  const future = open.filter((c) => t(c.startsAt) > t(now));
  const active = open.filter((c) => t(c.startsAt) <= t(now)).at(-1);
  if (!settings.enabled)
    return { closing, active, future, current: undefined, chain: [], wanted: 0 };

  if (active) {
    const count = Math.max(future.length, settings.upcoming);
    const chain = cycleWindows(settings, active.endsAt, count);
    return { closing, active, future, current: undefined, chain, wanted: settings.upcoming };
  }

  if (future.length === 0 && closing.length > 0) {
    // An outage that outlived every planned cycle: continue the weekly chain from the last end up to the window of `now`.
    const anchor = sorted.reduce((end, c) => Math.max(end, t(c.endsAt)), Number.NEGATIVE_INFINITY);
    let from = new Date(anchor);
    for (let step = 0; step < MAX_WALK; step++) {
      const [window] = cycleWindows(settings, from, 1);
      if (!window) return undefined;
      if (t(window.endsAt) > t(now)) {
        const chain = cycleWindows(settings, window.endsAt, settings.upcoming);
        return { closing, active, future, current: window, chain, wanted: settings.upcoming };
      }
      from = window.endsAt;
    }
    return undefined;
  }

  // No cycle runs now (cycles were just enabled, or enabled again after a pause): the first one starts at the configured
  // weekday and minute, and `upcoming` more follow it.
  const first = firstCycleStart(settings, now);
  const count = Math.max(future.length, 1 + settings.upcoming);
  return {
    closing,
    active,
    future,
    current: undefined,
    chain: cycleWindows(settings, first, count),
    wanted: 1 + settings.upcoming,
  };
}

const same = (a: CycleWindow, b: CycleWindow) =>
  t(a.startsAt) === t(b.startsAt) && t(a.endsAt) === t(b.endsAt);

export function planCycles(
  settings: TeamCycleSettings,
  cycles: readonly CycleLike[],
  now: Date,
): CyclePlan {
  const a = analyse(settings, cycles, now);
  if (!a) return { start: [], close: [], create: [], rebuildUpcoming: false };
  const close = a.closing.map((c) => c.id);
  if (!settings.enabled) return { start: [], close, create: [], rebuildUpcoming: false };

  const start = a.active && !a.active.startedAt ? [a.active.id] : [];
  const rebuildUpcoming = a.future.some((c, i) => {
    const expected = a.chain[i];
    return expected === undefined || !same(c, expected);
  });
  const create = [...(a.current ? [a.current] : []), ...a.chain.slice(a.future.length, a.wanted)];
  return { start, close, create, rebuildUpcoming };
}

/**
 * The windows the cycles that have not started must have, oldest cycle first: the same chain `planCycles` compares them
 * with. Chained from the end of the active cycle (whatever zone it was planned in), or from the configured weekday and
 * minute when no cycle is active. Empty when the team is disabled.
 */
export function rebuiltUpcoming(
  settings: TeamCycleSettings,
  cycles: readonly CycleLike[],
  now: Date,
): CycleWindow[] {
  const a = analyse(settings, cycles, now);
  if (!a) return [];
  return a.chain.slice(0, a.future.length);
}
