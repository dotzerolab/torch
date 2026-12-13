import { cycleWindows } from '@torch/shared/planning/calendar';
import { describe, expect, it } from 'vitest';
import {
  type CycleLike,
  type CyclePlan,
  planCycles,
  rebuiltUpcoming,
  type TeamCycleSettings,
} from './plan.ts';

// Expected instants are literals read once from the zone database (wall time to UTC) with a tool other than the code
// under test; the planner never computes them in these tests.
const iso = (d: Date) => d.toISOString().replace('.000Z', 'Z');
const at = (value: string) => new Date(value);

function team(over: Partial<TeamCycleSettings> = {}): TeamCycleSettings {
  return {
    timezone: 'UTC',
    weeks: 1,
    startWeekday: 1,
    startMinute: 0,
    enabled: true,
    upcoming: 2,
    ...over,
  };
}

let serial = 0;
/** A cycle row as the scheduler sees it. */
function row(
  number: number,
  startsAt: string,
  endsAt: string,
  over: Partial<CycleLike> = {},
): CycleLike {
  return {
    id: `cycle-${number}-${++serial}`,
    number,
    startsAt: at(startsAt),
    endsAt: at(endsAt),
    startedAt: null,
    completedAt: null,
    ...over,
  };
}

/** What the scheduler does with a plan, kept as small as the plan's own wording (close, rebuild, create, start). */
function apply(
  cycles: readonly CycleLike[],
  plan: CyclePlan,
  settings: TeamCycleSettings,
  now: Date,
): CycleLike[] {
  let next = cycles.map((c) => ({ ...c }));
  for (const id of plan.close) {
    const c = next.find((x) => x.id === id);
    if (c) c.completedAt = now;
  }
  if (plan.rebuildUpcoming) {
    const windows = rebuiltUpcoming(settings, cycles, now);
    const future = next
      .filter((c) => !c.completedAt && c.startsAt > now)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    future.forEach((c, i) => {
      const w = windows[i];
      if (w) {
        c.startsAt = w.startsAt;
        c.endsAt = w.endsAt;
      }
    });
  }
  let number = Math.max(0, ...next.map((c) => c.number));
  for (const w of plan.create) {
    number += 1;
    next.push({
      id: `new-${number}-${++serial}`,
      number,
      startsAt: w.startsAt,
      endsAt: w.endsAt,
      startedAt: null,
      completedAt: null,
    });
  }
  for (const c of next) {
    if (c.startedAt === null && !c.completedAt && c.startsAt <= now && c.endsAt > now) {
      c.startedAt = now;
    }
  }
  next = next.sort((a, b) => a.number - b.number);
  return next;
}

const empty = (plan: CyclePlan) =>
  plan.start.length === 0 &&
  plan.close.length === 0 &&
  plan.create.length === 0 &&
  !plan.rebuildUpcoming;

describe('planCycles', () => {
  it('a team that just enabled cycles on a Wednesday with start Monday gets its first cycle next Monday and 2 upcoming', () => {
    const settings = team({ weeks: 2 });
    const now = at('2027-04-07T10:00:00Z'); // a Wednesday
    const plan = planCycles(settings, [], now);
    expect(plan.close).toEqual([]);
    expect(plan.start).toEqual([]);
    expect(plan.rebuildUpcoming).toBe(false);
    expect(plan.create.map((w) => [iso(w.startsAt), iso(w.endsAt)])).toEqual([
      ['2027-04-12T00:00:00Z', '2027-04-26T00:00:00Z'],
      ['2027-04-26T00:00:00Z', '2027-05-10T00:00:00Z'],
      ['2027-05-10T00:00:00Z', '2027-05-24T00:00:00Z'],
    ]);
  });

  it('a missed 3-cycle outage closes 3 and starts the fourth in order', () => {
    const settings = team();
    const c1 = row(1, '2027-04-05T00:00:00Z', '2027-04-12T00:00:00Z', {
      startedAt: at('2027-04-05T00:00:00Z'),
    });
    const c2 = row(2, '2027-04-12T00:00:00Z', '2027-04-19T00:00:00Z');
    const c3 = row(3, '2027-04-19T00:00:00Z', '2027-04-26T00:00:00Z');
    const c4 = row(4, '2027-04-26T00:00:00Z', '2027-05-03T00:00:00Z');
    const now = at('2027-04-27T08:00:00Z');
    // Rows may arrive in any order.
    const plan = planCycles(settings, [c3, c1, c4, c2], now);
    expect(plan.close).toEqual([c1.id, c2.id, c3.id]);
    expect(plan.start).toEqual([c4.id]);
    expect(plan.create.map((w) => iso(w.startsAt))).toEqual([
      '2027-05-03T00:00:00Z',
      '2027-05-10T00:00:00Z',
    ]);
  });

  it('now exactly at endsAt closes that cycle and starts the next, once', () => {
    const settings = team();
    const c1 = row(1, '2027-04-05T00:00:00Z', '2027-04-12T00:00:00Z', {
      startedAt: at('2027-04-05T00:00:00Z'),
    });
    const c2 = row(2, '2027-04-12T00:00:00Z', '2027-04-19T00:00:00Z');
    const c3 = row(3, '2027-04-19T00:00:00Z', '2027-04-26T00:00:00Z');
    const now = at('2027-04-12T00:00:00Z');
    const plan = planCycles(settings, [c1, c2, c3], now);
    expect(plan.close).toEqual([c1.id]);
    expect(plan.start).toEqual([c2.id]);
    expect(plan.create.map((w) => iso(w.startsAt))).toEqual(['2027-04-26T00:00:00Z']);
    const after = apply([c1, c2, c3], plan, settings, now);
    expect(empty(planCycles(settings, after, now))).toBe(true);
  });

  it('a plan applied and re-planned at the same now is empty', () => {
    const settings = team({ weeks: 2 });
    const now = at('2027-04-07T10:00:00Z');
    const first = planCycles(settings, [], now);
    const cycles = apply([], first, settings, now);
    expect(empty(planCycles(settings, cycles, now))).toBe(true);
    // A later tick, still before the first start: nothing changes either.
    const later = at('2027-04-09T10:00:00Z');
    expect(empty(planCycles(settings, cycles, later))).toBe(true);
    // The first start and then the whole outage-free walk: each step is a single run.
    let walk = cycles;
    for (const iso of ['2027-04-12T00:00:00Z', '2027-04-26T00:00:00Z', '2027-05-10T00:00:00Z']) {
      const t = at(iso);
      walk = apply(walk, planCycles(settings, walk, t), settings, t);
      expect(empty(planCycles(settings, walk, t))).toBe(true);
      expect(walk.filter((c) => c.startedAt && !c.completedAt)).toHaveLength(1);
    }
    expect(walk.filter((c) => !c.startedAt)).toHaveLength(settings.upcoming);
  });

  it('a disabled team with one ended unclosed cycle: the plan only closes it', () => {
    const settings = team({ enabled: false });
    const c1 = row(1, '2027-04-05T00:00:00Z', '2027-04-12T00:00:00Z', {
      startedAt: at('2027-04-05T00:00:00Z'),
    });
    const c2 = row(2, '2027-04-12T00:00:00Z', '2027-04-19T00:00:00Z');
    const now = at('2027-04-13T00:00:00Z');
    const plan = planCycles(settings, [c1, c2], now);
    expect(plan).toEqual({ start: [], close: [c1.id], create: [], rebuildUpcoming: false });
  });

  it('a disabled team never starts or creates, even with nothing at all', () => {
    const settings = team({ enabled: false });
    expect(planCycles(settings, [], at('2027-04-07T10:00:00Z'))).toEqual({
      start: [],
      close: [],
      create: [],
      rebuildUpcoming: false,
    });
    const c1 = row(1, '2027-04-05T00:00:00Z', '2027-04-12T00:00:00Z');
    expect(planCycles(settings, [c1], at('2027-04-06T00:00:00Z'))).toEqual({
      start: [],
      close: [],
      create: [],
      rebuildUpcoming: false,
    });
  });

  it('changing weeks 2 to 1 sets rebuildUpcoming and leaves started and completed cycles untouched', () => {
    const before = team({ weeks: 2 });
    const done = row(1, '2027-03-22T00:00:00Z', '2027-04-05T00:00:00Z', {
      startedAt: at('2027-03-22T00:00:00Z'),
      completedAt: at('2027-04-05T00:00:00Z'),
    });
    const active = row(2, '2027-04-05T00:00:00Z', '2027-04-19T00:00:00Z', {
      startedAt: at('2027-04-05T00:00:00Z'),
    });
    const up1 = row(3, '2027-04-19T00:00:00Z', '2027-05-03T00:00:00Z');
    const up2 = row(4, '2027-05-03T00:00:00Z', '2027-05-17T00:00:00Z');
    const now = at('2027-04-08T09:00:00Z');
    expect(empty(planCycles(before, [done, active, up1, up2], now))).toBe(true);

    const after = team({ weeks: 1 });
    const plan = planCycles(after, [done, active, up1, up2], now);
    expect(plan.rebuildUpcoming).toBe(true);
    expect(plan.close).toEqual([]);
    expect(plan.start).toEqual([]);
    expect(plan.create).toEqual([]);
    expect(
      rebuiltUpcoming(after, [done, active, up1, up2], now).map((w) => [
        iso(w.startsAt),
        iso(w.endsAt),
      ]),
    ).toEqual([
      ['2027-04-19T00:00:00Z', '2027-04-26T00:00:00Z'],
      ['2027-04-26T00:00:00Z', '2027-05-03T00:00:00Z'],
    ]);
    const applied = apply([done, active, up1, up2], plan, after, now);
    expect(applied[0]).toEqual(done);
    expect(applied[1]).toEqual(active);
    expect(empty(planCycles(after, applied, now))).toBe(true);
  });

  it('never creates fewer or more than the upcoming count, and a larger count only adds', () => {
    const active = row(1, '2027-04-05T00:00:00Z', '2027-04-12T00:00:00Z', {
      startedAt: at('2027-04-05T00:00:00Z'),
    });
    const up1 = row(2, '2027-04-12T00:00:00Z', '2027-04-19T00:00:00Z');
    const now = at('2027-04-06T00:00:00Z');
    const plan = planCycles(team({ upcoming: 4 }), [active, up1], now);
    expect(plan.rebuildUpcoming).toBe(false);
    expect(plan.create.map((w) => iso(w.startsAt))).toEqual([
      '2027-04-19T00:00:00Z',
      '2027-04-26T00:00:00Z',
      '2027-05-03T00:00:00Z',
    ]);
    // A smaller count never removes a cycle.
    const two = row(3, '2027-04-19T00:00:00Z', '2027-04-26T00:00:00Z');
    expect(empty(planCycles(team({ upcoming: 1 }), [active, up1, two], now))).toBe(true);
  });

  it('Rome spring-forward week: the cycle that contains 2027-03-28T00:30:00Z is the one started on 2027-03-22', () => {
    const settings = team({ timezone: 'Europe/Rome' });
    // Monday 2027-03-15 00:00 and 2027-03-22 00:00 in Rome are 2027-03-14T23:00Z and 2027-03-21T23:00Z (CET).
    const w = cycleWindows(settings, at('2027-03-14T23:00:00Z'), 4);
    const cycles = w.map((x, i) =>
      row(i + 1, iso(x.startsAt), iso(x.endsAt), i === 0 ? { startedAt: x.startsAt } : {}),
    );
    const now = at('2027-03-28T00:30:00Z');
    const plan = planCycles(settings, cycles, now);
    const active = cycles[1];
    expect(plan.close).toEqual([cycles[0]?.id]);
    expect(plan.start).toEqual([active?.id]);
    expect(iso(active?.startsAt ?? new Date(0))).toBe('2027-03-21T23:00:00Z');
    // The week lasts until 22:00Z (167 hours), not 23:00Z.
    expect(iso(active?.endsAt ?? new Date(0))).toBe('2027-03-28T22:00:00Z');
  });

  it('fall-back: now at 2027-10-31T00:30:00Z and at 01:30:00Z both give the same active cycle', () => {
    const settings = team({ timezone: 'Europe/Rome' });
    const w = cycleWindows(settings, at('2027-10-17T22:00:00Z'), 4);
    const cycles = w.map((x, i) =>
      row(i + 1, iso(x.startsAt), iso(x.endsAt), i === 0 ? { startedAt: x.startsAt } : {}),
    );
    // Monday 2027-10-25 00:00 Rome is 2027-10-24T22:00Z; the week after starts 2027-10-31T23:00Z (169-hour week).
    expect(iso(cycles[1]?.startsAt ?? new Date(0))).toBe('2027-10-24T22:00:00Z');
    expect(iso(cycles[1]?.endsAt ?? new Date(0))).toBe('2027-10-31T23:00:00Z');
    for (const t of ['2027-10-31T00:30:00Z', '2027-10-31T01:30:00Z']) {
      const plan = planCycles(settings, cycles, at(t));
      expect(plan.close, t).toEqual([cycles[0]?.id]);
      expect(plan.start, t).toEqual([cycles[1]?.id]);
    }
    // Once the first of them is applied, the second changes nothing.
    const first = at('2027-10-31T00:30:00Z');
    const applied = apply(cycles, planCycles(settings, cycles, first), settings, first);
    expect(empty(planCycles(settings, applied, at('2027-10-31T01:30:00Z')))).toBe(true);
  });

  it('Auckland and Los Angeles teams at the same instant plan differently (one closes, one does not)', () => {
    const now = at('2027-05-09T13:00:00Z');
    const build = (timezone: string, start: string) => {
      const settings = team({ timezone });
      const w = cycleWindows(settings, at(start), 3);
      const cycles = w.map((x, i) =>
        row(i + 1, iso(x.startsAt), iso(x.endsAt), i === 0 ? { startedAt: x.startsAt } : {}),
      );
      return { settings, cycles };
    };
    // Monday 2027-05-03 00:00 is 2027-05-02T12:00Z in Auckland (NZST) and 2027-05-03T07:00Z in Los Angeles (PDT).
    const nz = build('Pacific/Auckland', '2027-05-02T12:00:00Z');
    const la = build('America/Los_Angeles', '2027-05-03T07:00:00Z');
    expect(iso(nz.cycles[0]?.endsAt ?? new Date(0))).toBe('2027-05-09T12:00:00Z');
    expect(iso(la.cycles[0]?.endsAt ?? new Date(0))).toBe('2027-05-10T07:00:00Z');
    const planNz = planCycles(nz.settings, nz.cycles, now);
    const planLa = planCycles(la.settings, la.cycles, now);
    expect(planNz.close).toEqual([nz.cycles[0]?.id]);
    expect(planNz.start).toEqual([nz.cycles[1]?.id]);
    expect(planLa.close).toEqual([]);
    expect(planLa.start).toEqual([]);
  });

  it('a timezone change mid-cycle keeps the active cycle and rebuilds the upcoming ones chained from its end', () => {
    const rome = team({ timezone: 'Europe/Rome' });
    // Monday 2027-03-15 00:00 in Rome is 2027-03-14T23:00Z; the week after it has a 167-hour week (spring forward).
    const w = cycleWindows(rome, at('2027-03-14T23:00:00Z'), 3);
    const [a, b, c] = w.map((x, i) =>
      row(i + 1, iso(x.startsAt), iso(x.endsAt), i === 0 ? { startedAt: x.startsAt } : {}),
    );
    if (!a || !b || !c) throw new Error('windows');
    const now = at('2027-03-17T12:00:00Z');
    expect(empty(planCycles(rome, [a, b, c], now))).toBe(true);
    expect(iso(b.endsAt)).toBe('2027-03-28T22:00:00Z');

    // A zone without daylight saving: the same wall week is 168 hours, so the upcoming windows move; the active one never.
    const kolkata = team({ timezone: 'Asia/Kolkata' });
    const plan = planCycles(kolkata, [a, b, c], now);
    expect(plan.rebuildUpcoming).toBe(true);
    expect(plan.close).toEqual([]);
    expect(plan.start).toEqual([]);
    const rebuilt = rebuiltUpcoming(kolkata, [a, b, c], now);
    expect(rebuilt.map((x) => [iso(x.startsAt), iso(x.endsAt)])).toEqual([
      ['2027-03-21T23:00:00Z', '2027-03-28T23:00:00Z'],
      ['2027-03-28T23:00:00Z', '2027-04-04T23:00:00Z'],
    ]);
    const applied = apply([a, b, c], plan, kolkata, now);
    expect(applied[0]).toEqual(a);
    // No overlap and no gap: each window starts where the one before ends, from the end of the active cycle.
    expect(iso(applied[1]?.startsAt ?? new Date(0))).toBe(iso(a.endsAt));
    expect(iso(applied[2]?.startsAt ?? new Date(0))).toBe(iso(applied[1]?.endsAt ?? new Date(0)));
    expect(empty(planCycles(kolkata, applied, now))).toBe(true);
  });

  it('an outage longer than every planned cycle starts the window that contains now and keeps the chain', () => {
    const settings = team();
    const c1 = row(1, '2027-04-05T00:00:00Z', '2027-04-12T00:00:00Z', {
      startedAt: at('2027-04-05T00:00:00Z'),
    });
    const c2 = row(2, '2027-04-12T00:00:00Z', '2027-04-19T00:00:00Z');
    const now = at('2027-05-05T09:00:00Z'); // the week of 2027-05-03
    const plan = planCycles(settings, [c1, c2], now);
    expect(plan.close).toEqual([c1.id, c2.id]);
    expect(plan.start).toEqual([]);
    // No row for the weeks nobody planned; the window of now and the upcoming ones continue the weekly chain.
    expect(plan.create.map((w) => [iso(w.startsAt), iso(w.endsAt)])).toEqual([
      ['2027-05-03T00:00:00Z', '2027-05-10T00:00:00Z'],
      ['2027-05-10T00:00:00Z', '2027-05-17T00:00:00Z'],
      ['2027-05-17T00:00:00Z', '2027-05-24T00:00:00Z'],
    ]);
    const applied = apply([c1, c2], plan, settings, now);
    expect(applied.filter((c) => c.startedAt && !c.completedAt)).toHaveLength(1);
    expect(empty(planCycles(settings, applied, now))).toBe(true);
  });

  it('a team that enables cycles again after a long pause starts from its configured weekday, not from the old chain', () => {
    const settings = team();
    const old = row(1, '2027-01-04T00:00:00Z', '2027-01-11T00:00:00Z', {
      startedAt: at('2027-01-04T00:00:00Z'),
      completedAt: at('2027-01-11T00:00:00Z'),
    });
    const now = at('2027-04-07T10:00:00Z');
    const plan = planCycles(settings, [old], now);
    expect(plan.close).toEqual([]);
    expect(plan.create.map((w) => iso(w.startsAt))).toEqual([
      '2027-04-12T00:00:00Z',
      '2027-04-19T00:00:00Z',
      '2027-04-26T00:00:00Z',
    ]);
  });

  it('a change of the start weekday before the first cycle began rebuilds the cycles that have not started', () => {
    const monday = team();
    const now = at('2027-04-07T10:00:00Z');
    const created = apply([], planCycles(monday, [], now), monday, now);
    const friday = team({ startWeekday: 5 });
    const plan = planCycles(friday, created, now);
    expect(plan.rebuildUpcoming).toBe(true);
    const applied = apply(created, plan, friday, now);
    expect(applied.map((c) => iso(c.startsAt))).toEqual([
      '2027-04-09T00:00:00Z',
      '2027-04-16T00:00:00Z',
      '2027-04-23T00:00:00Z',
    ]);
    expect(empty(planCycles(friday, applied, now))).toBe(true);
  });
});
