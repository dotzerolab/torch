// What the roadmap screen keeps besides the projects: the view (zoom, grouping and filters, all in the address so a link
// or the back button restores them), the span of days the axis covers, and the milestones of the rows in view.
import { useEffect, useMemo, useRef, useState } from 'react';
import { navigate, useLocation } from '../navigation.ts';
import { fetchMilestones } from '../planning/projects-api.ts';
import { PROJECT_STATUS_LIST, type ProjectDto, type ProjectStatus } from '../planning/types.ts';
import {
  dayToDate,
  localDay,
  parseDay,
  type RoadmapGroup,
  type RoadmapMilestone,
  type RoadmapScale,
} from './layout.ts';

/** One row of the timeline, in pixels. */
export const ROW_H = 36;
/** The axis header above the rows. */
export const HEAD_H = 40;
/** The sticky column with the project names. */
export const LEFT_W = 260;
/** Rows drawn above and below the ones in view. */
export const OVERSCAN = 10;

export const SCALES = ['week', 'month', 'quarter'] as const satisfies readonly RoadmapScale[];
export const GROUPS = [
  'none',
  'team',
  'lead',
  'status',
  'initiative',
] as const satisfies readonly RoadmapGroup[];

/** Pixels per day at each zoom. */
export const PX_PER_DAY: Record<RoadmapScale, number> = { week: 12, month: 4, quarter: 1.5 };

/** "No lead" in the lead filter. */
export const NO_LEAD = 'none';

export type RoadmapView = {
  scale: RoadmapScale;
  group: RoadmapGroup;
  status: ProjectStatus | '';
  team: string;
  lead: string;
  q: string;
};

const DEFAULT_SCALE: RoadmapScale = 'month';

export function readView(search: string): RoadmapView {
  const params = new URLSearchParams(search);
  const status = params.get('status');
  return {
    scale: SCALES.find((value) => value === params.get('scale')) ?? DEFAULT_SCALE,
    group: GROUPS.find((value) => value === params.get('group')) ?? 'none',
    status: PROJECT_STATUS_LIST.find((value) => value === status) ?? '',
    team: params.get('team') ?? '',
    lead: params.get('lead') ?? '',
    q: params.get('q') ?? '',
  };
}

/** The query of a view; what is at its default is left out. */
export function viewQuery(view: RoadmapView): string {
  const params = new URLSearchParams();
  if (view.scale !== DEFAULT_SCALE) params.set('scale', view.scale);
  if (view.group !== 'none') params.set('group', view.group);
  if (view.status) params.set('status', view.status);
  if (view.team) params.set('team', view.team);
  if (view.lead) params.set('lead', view.lead);
  if (view.q) params.set('q', view.q);
  return params.toString();
}

export function useRoadmapView(): {
  view: RoadmapView;
  set: (patch: Partial<RoadmapView>) => void;
} {
  const { pathname, search } = useLocation();
  const view = useMemo(() => readView(search), [search]);
  const set = (patch: Partial<RoadmapView>) => {
    // Read the address again: two keys in a row must not undo each other.
    const current = readView(window.location.search);
    const query = viewQuery({ ...current, ...patch });
    navigate(query === '' ? pathname : `${pathname}?${query}`, { replace: true });
  };
  return { view, set };
}

/** How far from today the axis reaches at most, however far a date lies. */
const MAX_BEFORE_DAYS = 3 * 365;
const MAX_AFTER_DAYS = 5 * 365;

/**
 * The days the axis covers: from the earliest date of any project (or today) to the latest, a month of margin on each
 * side, whole months, and never further than a few years from today. It does not depend on the filters, so the axis
 * does not move while someone types.
 */
export function axisSpan(
  projects: readonly Pick<ProjectDto, 'startDate' | 'targetDate'>[],
  today: Date,
): { from: Date; to: Date } {
  const todayDay = localDay(today);
  let low = todayDay;
  let high = todayDay;
  for (const project of projects) {
    for (const value of [project.startDate, project.targetDate]) {
      const day = parseDay(value);
      if (day === null) continue;
      if (day < low) low = day;
      if (day > high) high = day;
    }
  }
  low = Math.max(low - 30, todayDay - MAX_BEFORE_DAYS);
  high = Math.min(high + 30, todayDay + MAX_AFTER_DAYS);
  const first = dayToDate(low);
  const last = dayToDate(high);
  return {
    from: new Date(first.getFullYear(), first.getMonth(), 1),
    to: new Date(last.getFullYear(), last.getMonth() + 1, 0),
  };
}

/** A number that goes up each time `list` is a new array: the store makes one per refresh. */
export function useListTick(list: unknown): number {
  const last = useRef({ list, tick: 0 });
  if (last.current.list !== list) last.current = { list, tick: last.current.tick + 1 };
  return last.current.tick;
}

type Wanted = { id: string; tick: number };
type Cached = { tick: number; milestones: RoadmapMilestone[] };

const CONCURRENCY = 4;
/** Answers that arrive close together draw once. */
const BATCH_MS = 60;

/**
 * The milestones of the projects in view. A project list does not carry them and there is no call for all of them, so
 * each project is asked when its row comes near the window, a few at a time, and again after every refresh of the
 * projects list (`tick`): a milestone change does not touch its project, so the list's refresh is the clock. The old
 * markers stay on screen until the new ones arrive. A project that cannot be read has none.
 */
export function useMilestoneMarkers(
  workspaceId: string,
  wanted: readonly Wanted[],
): ReadonlyMap<string, readonly RoadmapMilestone[]> {
  const cache = useRef(new Map<string, Cached>());
  const asking = useRef(new Set<string>());
  const queue = useRef<Wanted[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [version, setVersion] = useState(0);
  const forWorkspace = useRef(workspaceId);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, []);

  if (forWorkspace.current !== workspaceId) {
    forWorkspace.current = workspaceId;
    cache.current = new Map();
    asking.current = new Set();
    queue.current = [];
  }

  const key = wanted.map((item) => `${item.id}@${item.tick}`).join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names the rows in view and the refresh they were asked for
  useEffect(() => {
    let alive = true;
    const bump = () => {
      if (timer.current !== null) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        if (mounted.current) setVersion((v) => v + 1);
      }, BATCH_MS);
    };
    const pump = () => {
      while (alive && asking.current.size < CONCURRENCY) {
        const next = queue.current.shift();
        if (!next) return;
        if (asking.current.has(next.id)) continue;
        asking.current.add(next.id);
        void fetchMilestones(workspaceId, next.id)
          .then(
            (milestones) =>
              milestones.map((m) => ({ id: m.id, name: m.name, targetDate: m.targetDate })),
            () => [] as RoadmapMilestone[],
          )
          .then((milestones) => {
            cache.current.set(next.id, { tick: next.tick, milestones });
            asking.current.delete(next.id);
            bump();
            pump();
          });
      }
    };
    queue.current = wanted.filter((item) => {
      const known = cache.current.get(item.id);
      return (known === undefined || known.tick !== item.tick) && !asking.current.has(item.id);
    });
    pump();
    return () => {
      alive = false;
      // A read in flight keeps its place: it lands in the cache, and the next effect picks the rest up.
      queue.current = [];
    };
  }, [key, workspaceId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` says the cache has new answers
  return useMemo(() => {
    const out = new Map<string, readonly RoadmapMilestone[]>();
    for (const [id, entry] of cache.current) out.set(id, entry.milestones);
    return out;
  }, [version]);
}
