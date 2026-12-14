// The roadmap timeline as numbers: where each bar, milestone and tick sits for a window of days. Pure and deterministic, so
// the screen can memoise it and a test can pin it. Everything is counted in whole calendar days: a project date is a day
// (`2027-03-01`, no zone) and the window is read in the viewer's own zone, so a daylight-saving change never moves a bar.
import type { ProjectDto } from '../planning/types.ts';

export type RoadmapScale = 'week' | 'month' | 'quarter';
export type RoadmapGroup = 'none' | 'team' | 'lead' | 'status' | 'initiative';

export type RoadmapMilestone = { id: string; name: string; targetDate: string | null };

/** What the timeline needs of a project: the list row, the initiatives it belongs to and the milestones read so far. */
export type RoadmapProject = Pick<
  ProjectDto,
  'id' | 'name' | 'status' | 'health' | 'startDate' | 'targetDate' | 'leadId' | 'teamIds'
> & {
  initiativeIds: readonly string[];
  milestones: readonly RoadmapMilestone[];
};

export type RoadmapOptions = {
  scale: RoadmapScale;
  /** The first day of the window (its calendar day in the viewer's zone). */
  from: Date;
  /** The last day of the window, included. */
  to: Date;
  group: RoadmapGroup;
  today: Date;
  /** The pixel width of the whole window. */
  width: number;
  /** The order of the group keys; a key it does not list follows, by key, and the "none" group (empty key) is last. */
  order?: readonly string[];
};

export type RoadmapBar = {
  x: number;
  w: number;
  /** The project starts before the window: the bar is cut at its left edge. */
  clippedStart: boolean;
  /** The project ends after the window: the bar is cut at its right edge. */
  clippedEnd: boolean;
};

export type RoadmapMarker = { id: string; name: string; date: string; x: number };

export type RoadmapGroupRow = {
  kind: 'group';
  id: string;
  group: Exclude<RoadmapGroup, 'none'>;
  /** The team, lead or initiative id, the status, or the empty string for "no lead" / "no initiative". */
  key: string;
  count: number;
};

export type RoadmapProjectRow = {
  kind: 'project';
  /** Unique in the list: a project in two groups has two rows. */
  id: string;
  groupKey: string | null;
  project: RoadmapProject;
  /** Absent when the project has no dates (it shows as a dot at the row start) or lies wholly outside the window. */
  bar: RoadmapBar | null;
  unscheduled: boolean;
  /** Where a project that lies wholly outside the window is, so the row can point to it. */
  offscreen: 'before' | 'after' | null;
  milestones: RoadmapMarker[];
};

export type RoadmapRow = RoadmapGroupRow | RoadmapProjectRow;

export type RoadmapTick = {
  x: number;
  /** Local midnight of the day the tick stands for. */
  date: Date;
  /** The tick starts a larger unit (a year, or a month on the week scale) and is drawn stronger. */
  major: boolean;
};

export type RoadmapLayout = {
  rows: RoadmapRow[];
  ticks: RoadmapTick[];
  /** The x of the today line, or null when today is outside the window. */
  today: number | null;
  width: number;
};

const DAY_MS = 86_400_000;
/** A bar is never thinner than this, so a one-day project can still be seen and hit. */
export const MIN_BAR_PX = 6;

/** The day number (days since 1970-01-01) of an instant's calendar day in the viewer's zone. */
export function localDay(date: Date): number {
  return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
}

/** The day number of `2027-03-01`, or null for anything else. */
export function parseDay(value: string | null): number | null {
  if (value === null || value.length < 10) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const date = Number(value.slice(8, 10));
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(date)) return null;
  return Math.round(Date.UTC(year, month - 1, date) / DAY_MS);
}

/** Local midnight of a day number. */
export function dayToDate(day: number): Date {
  const utc = new Date(day * DAY_MS);
  return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
}

function ticksOf(
  scale: RoadmapScale,
  fromDay: number,
  toDay: number,
  perDay: number,
): RoadmapTick[] {
  const ticks: RoadmapTick[] = [];
  const push = (day: number, major: boolean) =>
    ticks.push({ x: (day - fromDay) * perDay, date: dayToDate(day), major });
  if (scale === 'week') {
    // Weeks start on Monday; day 0 of the epoch (1970-01-01) is a Thursday, so a Monday is day 4 of every 7.
    for (let day = fromDay + ((((4 - fromDay) % 7) + 7) % 7); day <= toDay; day += 7) {
      // The first Monday of a month is the stronger tick.
      push(day, new Date(day * DAY_MS).getUTCDate() <= 7);
    }
    return ticks;
  }
  const step = scale === 'month' ? 1 : 3;
  const first = new Date(fromDay * DAY_MS);
  let year = first.getUTCFullYear();
  // Start at the unit that holds the window start: its month, or the January, April, July or October before it.
  let month =
    scale === 'month' ? first.getUTCMonth() : first.getUTCMonth() - (first.getUTCMonth() % 3);
  for (;;) {
    const day = Math.round(Date.UTC(year, month, 1) / DAY_MS);
    if (day > toDay) break;
    if (day >= fromDay) push(day, month === 0);
    month += step;
    if (month > 11) {
      year += Math.floor(month / 12);
      month %= 12;
    }
  }
  return ticks;
}

type Prepared = { project: RoadmapProject; start: number | null; end: number | null };

const byStart = (a: Prepared, b: Prepared): number => {
  // Scheduled projects by start, then end, then name, then id; the ones without dates after them, by name.
  if ((a.start === null) !== (b.start === null)) return a.start === null ? 1 : -1;
  if (a.start !== null && b.start !== null && a.start !== b.start) return a.start - b.start;
  if (a.end !== null && b.end !== null && a.end !== b.end) return a.end - b.end;
  if (a.project.name !== b.project.name) return a.project.name < b.project.name ? -1 : 1;
  return a.project.id < b.project.id ? -1 : a.project.id > b.project.id ? 1 : 0;
};

function groupKeys(project: RoadmapProject, group: RoadmapGroup): string[] {
  switch (group) {
    case 'none':
      return [''];
    case 'team':
      return project.teamIds.length > 0 ? [...new Set(project.teamIds)] : [''];
    case 'lead':
      return [project.leadId ?? ''];
    case 'status':
      return [project.status];
    case 'initiative':
      return project.initiativeIds.length > 0 ? [...new Set(project.initiativeIds)] : [''];
  }
}

/** Lays the projects out for a window. A project in two teams (or two initiatives) has a row in each group. */
export function layoutRoadmap(
  projects: readonly RoadmapProject[],
  opts: RoadmapOptions,
): RoadmapLayout {
  const fromDay = localDay(opts.from);
  const toDay = Math.max(fromDay, localDay(opts.to));
  const days = toDay - fromDay + 1;
  const width = Math.max(0, opts.width);
  const perDay = width / days;

  const prepared: Prepared[] = projects.map((project) => {
    const start = parseDay(project.startDate);
    const target = parseDay(project.targetDate);
    // A project with one date is a one-day mark on it; one with both is the days between them, both included.
    const first = start ?? target;
    const last = target ?? start;
    return first === null || last === null
      ? { project, start: null, end: null }
      : { project, start: Math.min(first, last), end: Math.max(first, last) };
  });

  const rowOf = (item: Prepared, groupKey: string | null): RoadmapProjectRow => {
    const { project, start, end } = item;
    let bar: RoadmapBar | null = null;
    let offscreen: RoadmapProjectRow['offscreen'] = null;
    if (start !== null && end !== null) {
      if (end < fromDay) offscreen = 'before';
      else if (start > toDay) offscreen = 'after';
      else {
        const clippedStart = start < fromDay;
        const clippedEnd = end > toDay;
        const left = (Math.max(start, fromDay) - fromDay) * perDay;
        const right = (Math.min(end, toDay) + 1 - fromDay) * perDay;
        bar = { x: left, w: Math.max(MIN_BAR_PX, right - left), clippedStart, clippedEnd };
      }
    }
    const milestones: RoadmapMarker[] = [];
    for (const milestone of project.milestones) {
      const day = parseDay(milestone.targetDate);
      if (day === null || day < fromDay || day > toDay || milestone.targetDate === null) continue;
      milestones.push({
        id: milestone.id,
        name: milestone.name,
        date: milestone.targetDate.slice(0, 10),
        x: (day - fromDay + 0.5) * perDay,
      });
    }
    return {
      kind: 'project',
      id: groupKey === null ? project.id : `${groupKey}/${project.id}`,
      groupKey,
      project,
      bar,
      unscheduled: start === null,
      offscreen,
      milestones,
    };
  };

  const rows: RoadmapRow[] = [];
  if (opts.group === 'none') {
    for (const item of [...prepared].sort(byStart)) rows.push(rowOf(item, null));
  } else {
    const buckets = new Map<string, Prepared[]>();
    for (const item of prepared) {
      for (const key of groupKeys(item.project, opts.group)) {
        const bucket = buckets.get(key);
        if (bucket) bucket.push(item);
        else buckets.set(key, [item]);
      }
    }
    const rank = new Map((opts.order ?? []).map((key, index) => [key, index]));
    const keys = [...buckets.keys()].sort((a, b) => {
      if ((a === '') !== (b === '')) return a === '' ? 1 : -1;
      const ra = rank.get(a) ?? Number.POSITIVE_INFINITY;
      const rb = rank.get(b) ?? Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const key of keys) {
      const bucket = (buckets.get(key) ?? []).sort(byStart);
      rows.push({
        kind: 'group',
        id: `group:${key}`,
        group: opts.group,
        key,
        count: bucket.length,
      });
      for (const item of bucket) rows.push(rowOf(item, key));
    }
  }

  const todayDay = localDay(opts.today);
  return {
    rows,
    ticks: ticksOf(opts.scale, fromDay, toDay, perDay),
    today: todayDay >= fromDay && todayDay <= toDay ? (todayDay - fromDay + 0.5) * perDay : null,
    width,
  };
}
