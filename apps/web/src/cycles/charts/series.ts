// The numbers behind the two cycle charts, as plain data: the axis (the cycle's own calendar days), one polyline per
// measure and the scale. No React and no drawing here, so a daylight-saving week is tested as numbers.
import { localDay } from '@torch/shared/planning/calendar';
import type { CycleStats } from '@torch/shared/planning/cycle-stats';
import { addDays } from '../../issues/model/day.ts';

export type ChartUnit = 'points' | 'count';

export type SeriesPoint = { x: number; day: string; value: number };

export type CycleSeries = {
  /** Every calendar day of the cycle in the team's zone, the first to the last; a 23- or 25-hour day is one entry. */
  axis: string[];
  unit: ChartUnit;
  scope: SeriesPoint[];
  completed: SeriesPoint[];
  remaining: SeriesPoint[];
  /** The even-pace line: the first scope on the first day, zero on the last day. Empty before the first day. */
  ideal: { x: number; value: number }[];
  /** The top of the vertical scale and the values worth a grid line. */
  max: number;
  ticks: number[];
};

/** The colours of the charts: names of design tokens, never literals, so both themes are the design system's job. */
export const CHART_TOKENS = {
  scope: 'fg-muted',
  completed: 'accent',
  remaining: 'warning',
  ideal: 'fg-subtle',
  grid: 'grid-line',
} as const;

/** The days a cycle covers, counted on the team's calendar: from the day it starts to the day before it ends. */
export function cycleAxis(cycle: { starts_at: string; ends_at: string }, zone: string): string[] {
  const first = localDay(new Date(cycle.starts_at), zone);
  // The end is the instant the next cycle starts, so the last day of this one is the day just before it.
  const last = localDay(new Date(new Date(cycle.ends_at).getTime() - 1), zone);
  const axis: string[] = [];
  for (let day = first; day <= last && axis.length < 400; day = addDays(day, 1)) axis.push(day);
  return axis;
}

/** The cycle's numbers in the chosen unit; a cycle with no estimates has only `count`. */
export const hasEstimates = (stats: CycleStats): boolean => stats.unit === 'points';

/** A vertical scale whose top is a round number above `highest`, with about four lines. */
function scale(highest: number): { max: number; ticks: number[] } {
  const wanted = Math.max(highest, 0) / 4;
  let step = 1;
  while (step < wanted) step *= wanted / step > 5 ? 10 : wanted / step > 2 ? 5 : 2;
  const tops = Math.max(4, Math.ceil(highest / step));
  const ticks = Array.from({ length: tops + 1 }, (_, i) => i * step);
  return { max: tops * step, ticks };
}

export function buildSeries(
  stats: CycleStats,
  cycle: { starts_at: string; ends_at: string },
  zone: string,
  unit: ChartUnit,
): CycleSeries {
  const axis = cycleAxis(cycle, zone);
  const at = new Map(axis.map((day, x) => [day, x]));
  const rows = stats.days.flatMap((entry) => {
    const x = at.get(entry.day);
    if (x === undefined) return [];
    const scope = unit === 'points' ? entry.scope : entry.scopeCount;
    const completed = unit === 'points' ? entry.completed : entry.completedCount;
    return [{ x, day: entry.day, scope, completed }];
  });
  const first = rows[0];
  const ideal =
    first && axis.length > 1
      ? [
          { x: 0, value: first.scope },
          { x: axis.length - 1, value: 0 },
        ]
      : [];
  const highest = Math.max(0, ...rows.map((row) => row.scope), first?.scope ?? 0);
  return {
    axis,
    unit,
    scope: rows.map((row) => ({ x: row.x, day: row.day, value: row.scope })),
    completed: rows.map((row) => ({ x: row.x, day: row.day, value: row.completed })),
    remaining: rows.map((row) => ({ x: row.x, day: row.day, value: row.scope - row.completed })),
    ideal,
    ...scale(highest),
  };
}

/** What an even pace would leave on a day of the axis (null when the cycle has no numbers yet). */
export function evenPaceAt(series: CycleSeries, x: number): number | null {
  const [start, end] = series.ideal;
  if (!start || !end || end.x === start.x) return null;
  const left = start.value * (1 - (x - start.x) / (end.x - start.x));
  return Math.max(0, Math.round(left * 10) / 10);
}

export type Plot = {
  axisLength: number;
  max: number;
  width: number;
  height: number;
  left: number;
  top: number;
};

const round = (value: number) => Math.round(value * 10) / 10;

/** The `points` attribute of a polyline: a day is a column of the axis, a larger value is higher up. */
export function polylinePoints(points: { x: number; value: number }[], plot: Plot): string {
  return points
    .map((point) => {
      const x =
        plot.axisLength <= 1
          ? plot.left + plot.width / 2
          : plot.left + (point.x / (plot.axisLength - 1)) * plot.width;
      const y = plot.top + plot.height - (point.value / plot.max) * plot.height;
      return `${round(x)},${round(y)}`;
    })
    .join(' ');
}

/** The x of a day of the axis in the plot, the same rule as the polylines. */
export function columnX(index: number, plot: Pick<Plot, 'axisLength' | 'width' | 'left'>): number {
  return plot.axisLength <= 1
    ? plot.left + plot.width / 2
    : plot.left + (index / (plot.axisLength - 1)) * plot.width;
}
