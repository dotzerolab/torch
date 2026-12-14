import type { CycleStats, CycleStatsDay } from '@torch/shared/planning/cycle-stats';
import { describe, expect, it } from 'vitest';
import { buildSeries, cycleAxis, hasEstimates, polylinePoints } from './series.ts';

const day = (d: string, scope: number, completed: number, extra: Partial<CycleStatsDay> = {}) => ({
  day: d,
  scope,
  completed,
  scopeCount: Math.round(scope / 2),
  completedCount: Math.round(completed / 2),
  ...extra,
});

const stats = (days: CycleStatsDay[], unit: CycleStats['unit'] = 'points'): CycleStats => ({
  cycleId: 'c1',
  unit,
  days,
  summary: {
    scopeAtStart: days[0]?.scope ?? 0,
    added: 0,
    removed: 0,
    completed: days.at(-1)?.completed ?? 0,
    rolledOverIn: 0,
    rolledOverOut: 0,
    remaining: 0,
  },
  byState: [],
});

// Monday 2027-03-22 00:00 in Rome (CET) to Monday 2027-03-29 00:00 (CEST): the week has a 23-hour day, Sunday the 28th.
const SPRING = { starts_at: '2027-03-21T23:00:00Z', ends_at: '2027-03-28T22:00:00Z' };
// Monday 2027-10-25 00:00 CEST to Monday 2027-11-01 00:00 CET: the week has a 25-hour day, Sunday the 31st.
const AUTUMN = { starts_at: '2027-10-24T22:00:00Z', ends_at: '2027-10-31T23:00:00Z' };

describe('cycleAxis', () => {
  it('a week with a 23-hour day is seven days', () => {
    expect(cycleAxis(SPRING, 'Europe/Rome')).toEqual([
      '2027-03-22',
      '2027-03-23',
      '2027-03-24',
      '2027-03-25',
      '2027-03-26',
      '2027-03-27',
      '2027-03-28',
    ]);
  });

  it('a week with a 25-hour day is seven days', () => {
    const axis = cycleAxis(AUTUMN, 'Europe/Rome');
    expect(axis).toHaveLength(7);
    expect(axis[0]).toBe('2027-10-25');
    expect(axis.at(-1)).toBe('2027-10-31');
  });

  it('reads the days in the team zone, not the viewer’s', () => {
    expect(cycleAxis(SPRING, 'America/Los_Angeles')[0]).toBe('2027-03-21');
  });

  it('a two-week cycle is fourteen days', () => {
    expect(
      cycleAxis(
        { starts_at: '2027-03-21T23:00:00Z', ends_at: '2027-04-04T22:00:00Z' },
        'Europe/Rome',
      ),
    ).toHaveLength(14);
  });
});

describe('buildSeries', () => {
  const days = [day('2027-03-22', 10, 0), day('2027-03-23', 12, 2), day('2027-03-24', 12, 5)];

  it('maps days to scope and completed polylines with the axis on the cycle’s days', () => {
    const series = buildSeries(stats(days), SPRING, 'Europe/Rome', 'points');
    expect(series.axis).toHaveLength(7);
    expect(series.scope).toEqual([
      { x: 0, day: '2027-03-22', value: 10 },
      { x: 1, day: '2027-03-23', value: 12 },
      { x: 2, day: '2027-03-24', value: 12 },
    ]);
    expect(series.completed.map((p) => [p.x, p.value])).toEqual([
      [0, 0],
      [1, 2],
      [2, 5],
    ]);
    expect(series.remaining.map((p) => p.value)).toEqual([10, 10, 7]);
  });

  it('the 23- and 25-hour days are one day each on the axis', () => {
    const spring = buildSeries(
      stats([day('2027-03-27', 8, 4), day('2027-03-28', 8, 6)]),
      SPRING,
      'Europe/Rome',
      'points',
    );
    expect(spring.completed.map((p) => p.x)).toEqual([5, 6]);
    const autumn = buildSeries(
      stats([day('2027-10-30', 8, 4), day('2027-10-31', 8, 6)]),
      AUTUMN,
      'Europe/Rome',
      'points',
    );
    expect(autumn.completed.map((p) => p.x)).toEqual([5, 6]);
  });

  it('counts issues when asked, whatever the cycle’s own unit', () => {
    const series = buildSeries(stats(days), SPRING, 'Europe/Rome', 'count');
    expect(series.scope.map((p) => p.value)).toEqual([5, 6, 6]);
    expect(series.completed.map((p) => p.value)).toEqual([0, 1, 3]);
  });

  it('draws an even-pace line from the first scope to zero on the last day', () => {
    const series = buildSeries(stats(days), SPRING, 'Europe/Rome', 'points');
    expect(series.ideal).toEqual([
      { x: 0, value: 10 },
      { x: 6, value: 0 },
    ]);
  });

  it('keeps the vertical scale above every value so nothing is cut off', () => {
    const series = buildSeries(stats(days), SPRING, 'Europe/Rome', 'points');
    expect(series.max).toBeGreaterThanOrEqual(12);
  });

  it('is empty, not broken, before the first day', () => {
    const series = buildSeries(stats([]), SPRING, 'Europe/Rome', 'points');
    expect(series.scope).toEqual([]);
    expect(series.ideal).toEqual([]);
    expect(series.max).toBeGreaterThan(0);
  });

  it('leaves out a day that is not on the axis', () => {
    const series = buildSeries(stats([day('2027-04-30', 8, 4)]), SPRING, 'Europe/Rome', 'points');
    expect(series.scope).toEqual([]);
  });
});

describe('hasEstimates', () => {
  it('is true only when the cycle is counted in points', () => {
    expect(hasEstimates(stats([], 'points'))).toBe(true);
    expect(hasEstimates(stats([], 'count'))).toBe(false);
  });
});

describe('polylinePoints', () => {
  it('scales a point to the plot: x by day on the axis, y by the maximum, top is large', () => {
    const text = polylinePoints(
      [
        { x: 0, value: 0 },
        { x: 6, value: 10 },
      ],
      { axisLength: 7, max: 10, width: 600, height: 200, left: 0, top: 0 },
    );
    expect(text).toBe('0,200 600,0');
  });

  it('puts a one-day axis in the middle', () => {
    const text = polylinePoints([{ x: 0, value: 5 }], {
      axisLength: 1,
      max: 10,
      width: 600,
      height: 200,
      left: 0,
      top: 0,
    });
    expect(text).toBe('300,100');
  });
});
