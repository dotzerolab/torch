import { describe, expect, it } from 'vitest';
import {
  layoutRoadmap,
  MIN_BAR_PX,
  type RoadmapOptions,
  type RoadmapProject,
  type RoadmapProjectRow,
} from './layout.ts';

const local = (year: number, month: number, day: number) => new Date(year, month - 1, day);

const project = (n: number, extra: Partial<RoadmapProject> = {}): RoadmapProject => ({
  id: `p${String(n).padStart(4, '0')}`,
  name: `Project ${n}`,
  status: 'started',
  health: null,
  startDate: null,
  targetDate: null,
  leadId: null,
  teamIds: ['t-eng'],
  initiativeIds: [],
  milestones: [],
  ...extra,
});

// 2027-01-01 to 2027-12-31 is 365 days; 365 px makes one day exactly one pixel.
const opts = (extra: Partial<RoadmapOptions> = {}): RoadmapOptions => ({
  scale: 'month',
  from: local(2027, 1, 1),
  to: local(2027, 12, 31),
  group: 'none',
  today: local(2027, 6, 15),
  width: 365,
  ...extra,
});

const projectRows = (rows: ReturnType<typeof layoutRoadmap>['rows']) =>
  rows.filter((row): row is RoadmapProjectRow => row.kind === 'project');

describe('layoutRoadmap', () => {
  it('a project from 2027-03-01 to 2027-04-15 on the month scale clips at the window edges and says so', () => {
    const p = project(1, { startDate: '2027-03-01', targetDate: '2027-04-15' });
    // Inside the window: whole bar, 31 + 30 + 15 = 46 days, from day 59 (Jan 31 + Feb 28).
    const inside = projectRows(layoutRoadmap([p], opts()).rows)[0]?.bar;
    expect(inside).toEqual({ x: 59, w: 46, clippedStart: false, clippedEnd: false });

    // A window that starts on 2027-03-15 and ends on 2027-04-01 cuts both ends.
    const cut = projectRows(
      layoutRoadmap([p], opts({ from: local(2027, 3, 15), to: local(2027, 4, 1), width: 18 })).rows,
    )[0]?.bar;
    expect(cut).toEqual({ x: 0, w: 18, clippedStart: true, clippedEnd: true });

    // Only the end is cut when the project starts inside the window.
    const right = projectRows(
      layoutRoadmap([p], opts({ from: local(2027, 2, 1), to: local(2027, 4, 1), width: 60 })).rows,
    )[0]?.bar;
    expect(right?.clippedStart).toBe(false);
    expect(right?.clippedEnd).toBe(true);
    expect(right?.x).toBeCloseTo(28, 5);
    expect((right?.x ?? 0) + (right?.w ?? 0)).toBeCloseTo(60, 5);
  });

  it('a project wholly outside the window has no bar and says on which side it is', () => {
    const rows = projectRows(
      layoutRoadmap(
        [
          project(1, { startDate: '2026-01-01', targetDate: '2026-02-01' }),
          project(2, { startDate: '2028-01-01', targetDate: '2028-02-01' }),
        ],
        opts(),
      ).rows,
    );
    expect(rows.map((row) => [row.bar, row.offscreen, row.unscheduled])).toEqual([
      [null, 'before', false],
      [null, 'after', false],
    ]);
  });

  it('a project with one date is a one-day bar, and a bar is never thinner than the minimum', () => {
    const rows = projectRows(
      layoutRoadmap([project(1, { targetDate: '2027-05-01' })], opts({ width: 36.5 })).rows,
    );
    expect(rows[0]?.unscheduled).toBe(false);
    expect(rows[0]?.bar?.w).toBe(MIN_BAR_PX);
  });

  it('no dates is unscheduled, a dot at the row start, and sorts last in its group', () => {
    const rows = projectRows(
      layoutRoadmap(
        [
          project(1),
          project(2, { startDate: '2027-05-01', targetDate: '2027-06-01' }),
          project(3, { startDate: '2027-02-01', targetDate: '2027-03-01' }),
        ],
        opts(),
      ).rows,
    );
    expect(rows.map((row) => row.project.id)).toEqual(['p0003', 'p0002', 'p0001']);
    expect(rows[2]?.unscheduled).toBe(true);
    expect(rows[2]?.bar).toBeNull();
    expect(rows[2]?.offscreen).toBeNull();
  });

  it('500 projects lay out in under 20 ms (printed, asserts < 50)', () => {
    const list = Array.from({ length: 500 }, (_, i) =>
      i % 10 === 0
        ? project(i)
        : project(i, {
            startDate: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`,
            targetDate: `2027-${String(((i * 7) % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`,
            teamIds: i % 5 === 0 ? ['t-eng', 't-ops'] : ['t-eng'],
            milestones: [
              { id: `m${i}a`, name: 'Alpha', targetDate: '2027-03-01' },
              { id: `m${i}b`, name: 'Beta', targetDate: '2027-09-01' },
            ],
          }),
    );
    const options = opts({
      from: local(2026, 1, 1),
      to: local(2028, 12, 31),
      width: 4400,
      group: 'team',
    });
    layoutRoadmap(list, options); // warm up the engine
    const runs = Array.from({ length: 7 }, () => {
      const t0 = performance.now();
      layoutRoadmap(list, options);
      return performance.now() - t0;
    }).sort((a, b) => a - b);
    const median = runs[3] ?? Number.POSITIVE_INFINITY;
    console.info(`layoutRoadmap, 500 projects: median ${median.toFixed(2)} ms (budget 20)`);
    expect(median).toBeLessThan(50);
  });

  it('grouping by team lists a two-team project under both', () => {
    const layout = layoutRoadmap(
      [
        project(1, {
          teamIds: ['t-eng', 't-ops'],
          startDate: '2027-02-01',
          targetDate: '2027-03-01',
        }),
        project(2, { teamIds: ['t-ops'] }),
      ],
      opts({ group: 'team', order: ['t-eng', 't-ops'] }),
    );
    expect(
      layout.rows.map((row) =>
        row.kind === 'group' ? `[${row.key} ${row.count}]` : `${row.groupKey}:${row.project.id}`,
      ),
    ).toEqual(['[t-eng 1]', 't-eng:p0001', '[t-ops 2]', 't-ops:p0001', 't-ops:p0002']);
    const ids = layout.rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('groups by lead, status and initiative, and puts "none" last', () => {
    const list = [
      project(1, { leadId: 'u2', status: 'planned', initiativeIds: ['i1', 'i2'] }),
      project(2, { leadId: null, status: 'started', initiativeIds: [] }),
      project(3, { leadId: 'u1', status: 'started', initiativeIds: ['i2'] }),
    ];
    const keys = (group: 'lead' | 'status' | 'initiative', order?: string[]) =>
      layoutRoadmap(list, opts({ group, ...(order ? { order } : {}) })).rows.flatMap((row) =>
        row.kind === 'group' ? [row.key] : [],
      );
    expect(keys('lead')).toEqual(['u1', 'u2', '']);
    expect(keys('status', ['planned', 'started'])).toEqual(['planned', 'started']);
    expect(keys('initiative')).toEqual(['i1', 'i2', '']);
  });

  it('milestones outside the bar still draw, and one outside the window or without a date does not', () => {
    const p = project(1, {
      startDate: '2027-03-01',
      targetDate: '2027-03-31',
      milestones: [
        { id: 'in', name: 'Inside', targetDate: '2027-03-10' },
        { id: 'before', name: 'Before', targetDate: '2027-01-10' },
        { id: 'after', name: 'After', targetDate: '2027-08-20' },
        { id: 'gone', name: 'Out of window', targetDate: '2029-01-01' },
        { id: 'open', name: 'No date', targetDate: null },
      ],
    });
    const row = projectRows(layoutRoadmap([p], opts()).rows)[0];
    expect(row?.milestones.map((m) => m.id)).toEqual(['in', 'before', 'after']);
    // Day 9 (Jan 10) in a one-pixel-a-day window: the middle of that day.
    expect(row?.milestones[1]?.x).toBeCloseTo(9.5, 5);
    expect(row?.milestones[1]?.date).toBe('2027-01-10');
  });

  it('quarter ticks start on quarter boundaries in the viewer’s zone', () => {
    const layout = layoutRoadmap(
      [],
      opts({
        scale: 'quarter',
        from: local(2026, 11, 20),
        to: local(2028, 2, 10),
        width: 800,
      }),
    );
    expect(layout.ticks.map((tick) => [tick.date.getFullYear(), tick.date.getMonth() + 1])).toEqual(
      [
        [2027, 1],
        [2027, 4],
        [2027, 7],
        [2027, 10],
        [2028, 1],
      ],
    );
    for (const tick of layout.ticks) {
      expect(tick.date.getDate()).toBe(1);
      expect(tick.date.getHours()).toBe(0);
      expect(tick.date.getMinutes()).toBe(0);
    }
    expect(layout.ticks.map((tick) => tick.major)).toEqual([true, false, false, false, true]);
    // The first tick is 42 days after 2026-11-20 of 449 days over 800 px.
    expect(layout.ticks[0]?.x).toBeCloseTo((42 * 800) / 448, 4);
  });

  it('month and week ticks: the 1st of each month, and Mondays', () => {
    const months = layoutRoadmap(
      [],
      opts({ scale: 'month', from: local(2027, 1, 15), to: local(2027, 4, 3) }),
    );
    expect(months.ticks.map((tick) => tick.date.getMonth() + 1)).toEqual([2, 3, 4]);
    const weeks = layoutRoadmap(
      [],
      opts({ scale: 'week', from: local(2027, 3, 1), to: local(2027, 3, 31) }),
    );
    // 2027-03-01 is a Monday.
    expect(weeks.ticks.map((tick) => tick.date.getDate())).toEqual([1, 8, 15, 22, 29]);
    expect(weeks.ticks.every((tick) => tick.date.getDay() === 1)).toBe(true);
    expect(weeks.ticks.map((tick) => tick.major)).toEqual([true, false, false, false, false]);
  });

  it('puts the today line on the middle of today, and none when today is outside the window', () => {
    expect(layoutRoadmap([], opts({ today: local(2027, 1, 1) })).today).toBeCloseTo(0.5, 5);
    expect(layoutRoadmap([], opts({ today: local(2026, 12, 31) })).today).toBeNull();
    expect(layoutRoadmap([], opts({ today: local(2028, 1, 1) })).today).toBeNull();
  });

  it('is deterministic and does not change its input', () => {
    const list = [project(2, { startDate: '2027-02-01' }), project(1, { startDate: '2027-02-01' })];
    const snapshot = JSON.stringify(list);
    const a = layoutRoadmap(list, opts({ group: 'team' }));
    const b = layoutRoadmap(list, opts({ group: 'team' }));
    expect(a).toEqual(b);
    expect(JSON.stringify(list)).toBe(snapshot);
    // Same start and end: the name, then the id, settle the order.
    expect(projectRows(a.rows).map((row) => row.project.id)).toEqual(['p0001', 'p0002']);
  });
});
