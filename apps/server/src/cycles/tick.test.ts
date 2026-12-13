// The cycle tick: what it creates, starts, closes and moves, on an injected clock. Every instant below is a literal read
// once from the zone database with a tool other than the code under test.
import {
  cycle,
  cycleDay,
  event,
  issue,
  issueActivity,
  notification,
  team,
} from '@torch/shared/db/schema';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { consumeWorkspace } from '../notifications/consume.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { tickCycles } from './tick.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[cycles/tick.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const at = (value: string) => new Date(value);
const iso = (d: Date | null | undefined) => (d ? d.toISOString().replace('.000Z', 'Z') : null);
const ZERO = { teams: 0, started: 0, closed: 0, created: 0, rolledOver: 0, days: 0 };

describe.skipIf(!databaseUrl)('the cycle tick', () => {
  const getDb = useSharedDatabase();
  let keySerial = 0;

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f };
  }

  type Settings = Partial<typeof team.$inferInsert>;

  /** A team with the default workflow and cycles on (UTC, one week, Monday 00:00, 2 upcoming unless said). */
  async function cyclingTeam(db: Db, f: WorkspaceFixture, settings: Settings = {}) {
    const made = await freshTeam(db, f, `C${++keySerial}`);
    await db.orm
      .update(team)
      .set({ cyclesEnabled: true, cycleWeeks: 1, ...settings })
      .where(eq(team.id, made.team.id));
    return made;
  }

  const tick = (db: Db, teamId: string, now: string) =>
    tickCycles(db.orm, at(now), { teamIds: [teamId], log: () => {} });

  const cyclesOf = (db: Db, teamId: string) =>
    db.orm.select().from(cycle).where(eq(cycle.teamId, teamId)).orderBy(asc(cycle.number));

  const eventsOf = (db: Db, workspaceId: string, pattern = 'cycle.%') =>
    db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, workspaceId), like(event.type, pattern)))
      .orderBy(asc(event.ord));

  const daysOf = (db: Db, cycleId: string) =>
    db.orm.select().from(cycleDay).where(eq(cycleDay.cycleId, cycleId)).orderBy(asc(cycleDay.day));

  const place = (db: Db, issueId: string, cycleId: string | null) =>
    db.orm.update(issue).set({ cycleId }).where(eq(issue.id, issueId));

  async function totals(db: Db, workspaceId: string) {
    const count = async (table: 'cycle' | 'event' | 'issue_activity' | 'cycle_day') => {
      const { rows } = await db.pool.query(
        `select count(*)::int as n from ${table} where workspace_id = $1`,
        [workspaceId],
      );
      return rows[0].n as number;
    };
    return {
      cycles: await count('cycle'),
      events: await count('event'),
      activity: await count('issue_activity'),
      days: await count('cycle_day'),
    };
  }

  it('enabling cycles on a team creates the first cycle at the configured weekday/minute and 2 upcoming, no event until it starts', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f, { cycleWeeks: 2, cycleStartMinute: 570 }); // Monday 09:30 UTC
    const counts = await tick(db, t.team.id, '2027-04-07T10:00:00Z'); // a Wednesday
    expect(counts).toEqual({ ...ZERO, teams: 1, created: 3 });
    const rows = await cyclesOf(db, t.team.id);
    expect(rows.map((c) => [c.number, iso(c.startsAt), iso(c.endsAt), c.timezone])).toEqual([
      [1, '2027-04-12T09:30:00Z', '2027-04-26T09:30:00Z', 'UTC'],
      [2, '2027-04-26T09:30:00Z', '2027-05-10T09:30:00Z', 'UTC'],
      [3, '2027-05-10T09:30:00Z', '2027-05-24T09:30:00Z', 'UTC'],
    ]);
    expect(rows.every((c) => c.startedAt === null && c.completedAt === null)).toBe(true);
    expect(await eventsOf(db, f.workspaceId)).toEqual([]);
  });

  it('at the end instant the cycle closes, completed issues stay in it, started/unstarted/backlog issues move once, archived issues stay and drop out of scope; one cycle.completed and one cycle.started event', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f, { cycleWeeks: 2 });
    await tick(db, t.team.id, '2027-04-07T10:00:00Z');
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    const [c1, c2] = await cyclesOf(db, t.team.id);
    if (!c1 || !c2) throw new Error('cycles missing');
    expect(iso(c1.startedAt)).toBe('2027-04-12T00:00:00Z');

    const make = async (
      title: string,
      type: 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled',
      estimate: number,
    ) => {
      const row = await makeIssue(db, f, t.team.id, title, { stateId: t.stateId(type), estimate });
      await place(db, row.id, c1.id);
      return row;
    };
    const backlog = await make('Backlog one', 'backlog', 2);
    const todo = await make('Todo one', 'unstarted', 3);
    const doing = await make('Doing one', 'started', 5);
    const done = await make('Done one', 'completed', 8);
    const dropped = await make('Dropped one', 'canceled', 13);
    const archived = await make('Archived one', 'started', 21);
    await db.orm
      .update(issue)
      .set({ archivedAt: at('2027-04-15T00:00:00Z') })
      .where(eq(issue.id, archived.id));

    const before = await totals(db, f.workspaceId);
    const counts = await tick(db, t.team.id, '2027-04-26T00:00:00Z');
    expect(counts).toEqual({
      teams: 1,
      started: 1,
      closed: 1,
      created: 1,
      rolledOver: 3,
      days: 14,
    });

    const placed = async (id: string) =>
      (await db.orm.select({ cycleId: issue.cycleId }).from(issue).where(eq(issue.id, id)))[0]
        ?.cycleId;
    for (const moved of [backlog, todo, doing]) expect(await placed(moved.id)).toBe(c2.id);
    for (const stayed of [done, dropped, archived]) expect(await placed(stayed.id)).toBe(c1.id);

    // One activity row per moved issue, by the system, naming the real cycles.
    for (const moved of [backlog, todo, doing]) {
      const rows = (
        await db.orm.select().from(issueActivity).where(eq(issueActivity.issueId, moved.id))
      ).filter((r) => r.field === 'cycleId' && r.type === 'issue.field_changed');
      expect(rows).toHaveLength(1); // the rollover (the test placed the issue without history)
      const last = rows.at(-1);
      expect(last).toMatchObject({
        actorId: null,
        client: 'system',
        fromValue: c1.id,
        toValue: c2.id,
      });
    }
    for (const stayed of [done, dropped, archived]) {
      const rows = (
        await db.orm.select().from(issueActivity).where(eq(issueActivity.issueId, stayed.id))
      ).filter((r) => r.client === 'system');
      expect(rows).toEqual([]);
    }

    const events = await eventsOf(db, f.workspaceId);
    expect(events.map((e) => [e.type, e.subjectId])).toEqual([
      ['cycle.started', c1.id],
      ['cycle.completed', c1.id],
      ['cycle.started', c2.id],
    ]);
    expect(events[1]?.data).toEqual({
      number: 1,
      name: null,
      teamKey: t.team.key,
      completedCount: 1,
      rolledOverCount: 3,
      scopeCount: 4,
    });
    const moves = await eventsOf(db, f.workspaceId, 'issue.updated');
    const system = moves.filter((e) => e.client === 'system');
    expect(system).toHaveLength(3);
    expect(system.every((e) => e.actorId === null)).toBe(true);
    expect(await totals(db, f.workspaceId)).toEqual({
      cycles: before.cycles + 1,
      events: before.events + 2 + 3, // completed + started + three moves
      activity: before.activity + 3,
      days: before.days + 14,
    });

    // The day rows hold the state at tick time: the archived and canceled issues are not in scope; points follow estimates.
    const days = await daysOf(db, c1.id);
    expect(days).toHaveLength(14);
    expect(days[0]).toMatchObject({
      day: '2027-04-12',
      scopeCount: 4,
      scopePoints: 18,
      completedCount: 1,
      completedPoints: 8,
    });
    expect(days.at(-1)?.day).toBe('2027-04-25');
  });

  it('a second tick at the same now writes nothing', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f);
    await tick(db, t.team.id, '2027-04-07T10:00:00Z');
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    const [c1] = await cyclesOf(db, t.team.id);
    const row = await makeIssue(db, f, t.team.id, 'Moves once', { stateId: t.stateId('started') });
    await place(db, row.id, c1?.id ?? null);
    const now = '2027-04-19T00:00:00Z';
    expect((await tick(db, t.team.id, now)).rolledOver).toBe(1);
    const after = await totals(db, f.workspaceId);
    expect(await tick(db, t.team.id, now)).toEqual(ZERO);
    expect(await totals(db, f.workspaceId)).toEqual(after);
  });

  it('after an outage of 3 cycles: 3 completed events in order, the issues are in the active cycle, no activity row names an intermediate cycle as target', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f);
    await tick(db, t.team.id, '2027-04-07T10:00:00Z'); // cycles 1-3: 04-12, 04-19, 04-26
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    const [c1, c2, c3] = await cyclesOf(db, t.team.id);
    if (!c1 || !c2 || !c3) throw new Error('cycles missing');
    const x = await makeIssue(db, f, t.team.id, 'In the first', { stateId: t.stateId('started') });
    const y = await makeIssue(db, f, t.team.id, 'In the second', {
      stateId: t.stateId('unstarted'),
    });
    const z = await makeIssue(db, f, t.team.id, 'In the third', { stateId: t.stateId('backlog') });
    await place(db, x.id, c1.id);
    await place(db, y.id, c2.id);
    await place(db, z.id, c3.id);

    // Nobody ticked for three weeks: the third cycle ended at 2027-05-03T00:00:00Z.
    const counts = await tick(db, t.team.id, '2027-05-04T08:00:00Z');
    expect(counts).toMatchObject({ teams: 1, closed: 3, started: 1, rolledOver: 3 });
    const rows = await cyclesOf(db, t.team.id);
    const active = rows.find((c) => c.startedAt !== null && c.completedAt === null);
    expect(active && iso(active.startsAt)).toBe('2027-05-03T00:00:00Z');
    expect(rows.filter((c) => c.completedAt !== null).map((c) => c.number)).toEqual([1, 2, 3]);

    const completed = (await eventsOf(db, f.workspaceId, 'cycle.completed')).map(
      (e) => e.subjectId,
    );
    expect(completed).toEqual([c1.id, c2.id, c3.id]);
    const started = (await eventsOf(db, f.workspaceId, 'cycle.started')).map((e) => e.subjectId);
    expect(started).toEqual([c1.id, active?.id]);

    for (const moved of [x, y, z]) {
      const [now] = await db.orm.select().from(issue).where(eq(issue.id, moved.id));
      expect(now?.cycleId).toBe(active?.id);
      const targets = (
        await db.orm.select().from(issueActivity).where(eq(issueActivity.issueId, moved.id))
      )
        .filter((r) => r.client === 'system' && r.field === 'cycleId')
        .map((r) => r.toValue);
      expect(targets).toEqual([active?.id]);
    }
    // Two cycles that never started have nothing to say about their days.
    expect(await daysOf(db, c2.id)).toEqual([]);
    expect(await daysOf(db, c3.id)).toEqual([]);
    // A day nobody ticked in takes the values of the first tick after it: the days of the first cycle are all there.
    expect((await daysOf(db, c1.id)).map((d) => d.day)).toEqual([
      '2027-04-12',
      '2027-04-13',
      '2027-04-14',
      '2027-04-15',
      '2027-04-16',
      '2027-04-17',
      '2027-04-18',
    ]);
  });

  it('Auckland team closes at its midnight while a Los Angeles team with the same settings does not, same now', async () => {
    const { db, f } = await world();
    const nz = await cyclingTeam(db, f, { timezone: 'Pacific/Auckland' });
    const la = await cyclingTeam(db, f, { timezone: 'America/Los_Angeles' });
    for (const t of [nz, la]) {
      await tick(db, t.team.id, '2027-04-28T10:00:00Z');
    }
    // Monday 2027-05-03 00:00 is 2027-05-02T12:00:00Z in Auckland (NZST) and 2027-05-03T07:00:00Z in Los Angeles (PDT).
    expect(iso((await cyclesOf(db, nz.team.id))[0]?.startsAt)).toBe('2027-05-02T12:00:00Z');
    expect(iso((await cyclesOf(db, la.team.id))[0]?.startsAt)).toBe('2027-05-03T07:00:00Z');
    await tick(db, nz.team.id, '2027-05-02T12:00:00Z');
    await tick(db, la.team.id, '2027-05-03T07:00:00Z');

    const now = '2027-05-09T13:00:00Z';
    expect((await tick(db, nz.team.id, now)).closed).toBe(1);
    expect((await tick(db, la.team.id, now)).closed).toBe(0);
    const [nzFirst] = await cyclesOf(db, nz.team.id);
    const [laFirst] = await cyclesOf(db, la.team.id);
    expect(iso(nzFirst?.completedAt)).toBe(now);
    expect(laFirst?.completedAt).toBeNull();
  });

  it('Europe/Rome fold day: ticks at 2027-10-31T00:30:00Z and 01:30:00Z start and close nothing twice; spring-forward week: the cycle ends at 2027-03-28T22:00:00Z', async () => {
    const { db, f } = await world();

    // Spring forward: Monday 2027-03-22 00:00 is 2027-03-21T23:00:00Z, the next Monday 00:00 is 2027-03-28T22:00:00Z.
    const spring = await cyclingTeam(db, f, { timezone: 'Europe/Rome' });
    await tick(db, spring.team.id, '2027-03-10T10:00:00Z');
    for (const now of ['2027-03-14T23:00:00Z', '2027-03-21T23:00:00Z', '2027-03-28T22:00:00Z']) {
      await tick(db, spring.team.id, now);
    }
    const march = await cyclesOf(db, spring.team.id);
    expect(march.map((c) => [iso(c.startsAt), iso(c.endsAt)]).slice(0, 3)).toEqual([
      ['2027-03-14T23:00:00Z', '2027-03-21T23:00:00Z'],
      ['2027-03-21T23:00:00Z', '2027-03-28T22:00:00Z'],
      ['2027-03-28T22:00:00Z', '2027-04-04T22:00:00Z'],
    ]);
    expect(iso(march[1]?.completedAt)).toBe('2027-03-28T22:00:00Z');
    expect(iso(march[2]?.startedAt)).toBe('2027-03-28T22:00:00Z');

    // Fall back (the clocks go back at 2027-10-31T01:00:00Z): the cycle of that week lasts 169 hours.
    const fall = await cyclingTeam(db, f, { timezone: 'Europe/Rome' });
    await tick(db, fall.team.id, '2027-10-13T10:00:00Z');
    await tick(db, fall.team.id, '2027-10-17T22:00:00Z');
    await tick(db, fall.team.id, '2027-10-24T22:00:00Z');
    const quiet = [];
    for (const now of ['2027-10-31T00:30:00Z', '2027-10-31T01:30:00Z', '2027-10-31T02:30:00Z']) {
      quiet.push(await tick(db, fall.team.id, now));
    }
    expect(quiet.map((c) => c.started + c.closed + c.created)).toEqual([0, 0, 0]);
    const october = await cyclesOf(db, fall.team.id);
    expect(iso(october[1]?.startsAt)).toBe('2027-10-24T22:00:00Z');
    expect(iso(october[1]?.endsAt)).toBe('2027-10-31T23:00:00Z');
    expect(october[1]?.completedAt).toBeNull();
    const last = await tick(db, fall.team.id, '2027-10-31T23:00:00Z');
    expect(last).toMatchObject({ closed: 1, started: 1 });
    expect(await tick(db, fall.team.id, '2027-10-31T23:00:00Z')).toEqual(ZERO);
    const closed = (await eventsOf(db, f.workspaceId, 'cycle.completed')).filter(
      (e) => e.teamId === fall.team.id,
    );
    expect(closed).toHaveLength(2);
  });

  it('a team that changes timezone from Rome to Asia/Kolkata mid-cycle: the active cycle keeps its instants, the upcoming ones are rebuilt chained from its end, no overlap, no gap', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f, { timezone: 'Europe/Rome' });
    await tick(db, t.team.id, '2027-03-10T10:00:00Z');
    await tick(db, t.team.id, '2027-03-14T23:00:00Z');
    const before = await cyclesOf(db, t.team.id);
    expect(before.map((c) => iso(c.endsAt))).toEqual([
      '2027-03-21T23:00:00Z',
      '2027-03-28T22:00:00Z',
      '2027-04-04T22:00:00Z',
    ]);

    await db.orm.update(team).set({ timezone: 'Asia/Kolkata' }).where(eq(team.id, t.team.id));
    const counts = await tick(db, t.team.id, '2027-03-17T12:00:00Z');
    expect(counts).toMatchObject({ teams: 1, closed: 0, started: 0, created: 0 });
    const after = await cyclesOf(db, t.team.id);
    expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id)); // rows moved in place, none made or removed
    expect(after[0]).toMatchObject({ timezone: 'Europe/Rome' });
    expect(iso(after[0]?.startsAt)).toBe('2027-03-14T23:00:00Z');
    expect(iso(after[0]?.endsAt)).toBe('2027-03-21T23:00:00Z');
    expect(after.slice(1).map((c) => [iso(c.startsAt), iso(c.endsAt), c.timezone])).toEqual([
      ['2027-03-21T23:00:00Z', '2027-03-28T23:00:00Z', 'Asia/Kolkata'],
      ['2027-03-28T23:00:00Z', '2027-04-04T23:00:00Z', 'Asia/Kolkata'],
    ]);
    for (let i = 1; i < after.length; i++) {
      expect(iso(after[i]?.startsAt)).toBe(iso(after[i - 1]?.endsAt));
    }
    expect(await tick(db, t.team.id, '2027-03-17T12:00:00Z')).toEqual(ZERO);
  });

  it('cycle_day: one row per local day of the cycle, the day boundary follows the team zone (a 23-hour and a 25-hour day both get exactly one row)', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f, { timezone: 'Europe/Rome' });
    // Cycle of 2027-03-22 .. 2027-03-28 holds the 23-hour Sunday; the one of 2027-10-25 .. 2027-10-31 the 25-hour Sunday.
    await tick(db, t.team.id, '2027-03-10T10:00:00Z');
    for (const now of [
      '2027-03-14T23:00:00Z',
      '2027-03-21T23:00:00Z',
      '2027-03-23T09:00:00Z', // a tick in the middle of a day records the days that ended and no more
      '2027-03-27T23:30:00Z',
      '2027-03-28T22:00:00Z',
    ]) {
      await tick(db, t.team.id, now);
    }
    const [, march] = await cyclesOf(db, t.team.id);
    expect((await daysOf(db, march?.id ?? '')).map((d) => d.day)).toEqual([
      '2027-03-22',
      '2027-03-23',
      '2027-03-24',
      '2027-03-25',
      '2027-03-26',
      '2027-03-27',
      '2027-03-28',
    ]);

    const fall = await cyclingTeam(db, f, { timezone: 'Europe/Rome' });
    await tick(db, fall.team.id, '2027-10-13T10:00:00Z');
    for (const now of [
      '2027-10-17T22:00:00Z',
      '2027-10-24T22:00:00Z',
      '2027-10-31T00:30:00Z',
      '2027-10-31T01:30:00Z',
      '2027-10-31T23:00:00Z',
    ]) {
      await tick(db, fall.team.id, now);
    }
    const [, october] = await cyclesOf(db, fall.team.id);
    expect((await daysOf(db, october?.id ?? '')).map((d) => d.day)).toEqual([
      '2027-10-25',
      '2027-10-26',
      '2027-10-27',
      '2027-10-28',
      '2027-10-29',
      '2027-10-30',
      '2027-10-31',
    ]);
  });

  it('cycle_day rows are snapshots of the end of each day: later edits never change them, and a day nobody ticked in takes the values of the next tick', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f);
    await tick(db, t.team.id, '2027-04-07T10:00:00Z');
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    const [c1] = await cyclesOf(db, t.team.id);
    const row = await makeIssue(db, f, t.team.id, 'Finishes on the 13th', {
      stateId: t.stateId('started'),
      estimate: 5,
    });
    await place(db, row.id, c1?.id ?? null);

    await tick(db, t.team.id, '2027-04-13T00:05:00Z'); // records 04-12: nothing completed
    await db.orm
      .update(issue)
      .set({ stateId: t.stateId('completed'), completedAt: at('2027-04-13T15:00:00Z') })
      .where(eq(issue.id, row.id));
    // Nobody ticks on the 14th and the 15th; the tick of the 16th records 04-13, 04-14 and 04-15 with what it sees.
    await tick(db, t.team.id, '2027-04-16T00:05:00Z');
    let days = await daysOf(db, c1?.id ?? '');
    expect(days.map((d) => [d.day, d.completedCount, d.completedPoints])).toEqual([
      ['2027-04-12', 0, 0],
      ['2027-04-13', 1, 5],
      ['2027-04-14', 1, 5],
      ['2027-04-15', 1, 5],
    ]);
    // An edit after the fact changes no recorded day.
    await db.orm.update(issue).set({ estimate: 13 }).where(eq(issue.id, row.id));
    await tick(db, t.team.id, '2027-04-16T06:00:00Z');
    days = await daysOf(db, c1?.id ?? '');
    expect(days.map((d) => d.scopePoints)).toEqual([5, 5, 5, 5]);
  });

  it("a disabled team's active cycle is closed at its end and no new one is created", async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f);
    await tick(db, t.team.id, '2027-04-07T10:00:00Z');
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    const [c1] = await cyclesOf(db, t.team.id);
    const row = await makeIssue(db, f, t.team.id, 'Left without a cycle', {
      stateId: t.stateId('started'),
    });
    await place(db, row.id, c1?.id ?? null);
    await db.orm.update(team).set({ cyclesEnabled: false }).where(eq(team.id, t.team.id));

    // Before the end nothing happens, not even a refill.
    expect(await tick(db, t.team.id, '2027-04-15T00:00:00Z')).toEqual({
      ...ZERO,
      days: 3,
      teams: 1,
    });
    const counts = await tick(db, t.team.id, '2027-04-19T00:00:00Z');
    expect(counts).toMatchObject({ teams: 1, closed: 1, started: 0, created: 0, rolledOver: 1 });
    const [first] = await cyclesOf(db, t.team.id);
    expect(iso(first?.completedAt)).toBe('2027-04-19T00:00:00Z');
    const [now] = await db.orm.select().from(issue).where(eq(issue.id, row.id));
    expect(now?.cycleId).toBeNull(); // no cycle runs, and an issue is never left in a closed one

    // The unstarted cycles close when their end passes, and then nothing is left to do.
    await tick(db, t.team.id, '2027-05-20T00:00:00Z');
    expect(await tick(db, t.team.id, '2027-05-20T00:00:00Z')).toEqual(ZERO);
    const rows = await cyclesOf(db, t.team.id);
    expect(rows).toHaveLength(3);
    expect(rows.every((c) => c.completedAt !== null)).toBe(true);
    expect(await eventsOf(db, f.workspaceId, 'cycle.started')).toHaveLength(1);
  });

  it('a rollover by the system tells nobody: no notification, even for the subscribers and the assignee of the issue', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f);
    await tick(db, t.team.id, '2027-04-07T10:00:00Z');
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    const [c1] = await cyclesOf(db, t.team.id);
    const row = await makeIssue(db, f, t.team.id, 'Watched', {
      stateId: t.stateId('started'),
      assigneeId: f.members.member.id,
      subscriberIds: [f.members.admin.id, f.members.guest.id],
    });
    await place(db, row.id, c1?.id ?? null);
    await consumeWorkspace(db.orm, f.workspaceId, { log: () => {} });
    const base = await db.orm
      .select()
      .from(notification)
      .where(eq(notification.workspaceId, f.workspaceId));

    await tick(db, t.team.id, '2027-04-19T00:00:00Z');
    const read = await consumeWorkspace(db.orm, f.workspaceId, { log: () => {} });
    expect(read.processed).toBeGreaterThanOrEqual(3); // completed, the move, the next start
    const after = await db.orm
      .select()
      .from(notification)
      .where(eq(notification.workspaceId, f.workspaceId));
    expect(after.map((n) => n.id).sort()).toEqual(base.map((n) => n.id).sort());
  });

  it('an issue created by a person afterwards is untouched by a tick that has nothing to move', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f);
    await tick(db, t.team.id, '2027-04-07T10:00:00Z');
    const row = await makeIssue(db, f, t.team.id, 'Loose', { stateId: t.stateId('backlog') });
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    await tick(db, t.team.id, '2027-04-19T00:00:00Z');
    const [now] = await db.orm.select().from(issue).where(eq(issue.id, row.id));
    expect(now?.cycleId).toBeNull();
    expect(now?.updatedAt).toEqual(row.updatedAt);
  });

  it('1,000 issues in a closing cycle move in one transaction in under 2 s (printed)', async () => {
    const { db, f } = await world();
    const t = await cyclingTeam(db, f);
    await tick(db, t.team.id, '2027-04-07T10:00:00Z');
    await tick(db, t.team.id, '2027-04-12T00:00:00Z');
    const [c1, c2] = await cyclesOf(db, t.team.id);
    if (!c1 || !c2) throw new Error('cycles missing');
    const stateId = t.stateId('started');
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      workspaceId: f.workspaceId,
      teamId: t.team.id,
      number: i + 1,
      title: `Bulk ${i + 1}`,
      stateId,
      creatorId: f.members.owner.id,
      cycleId: c1.id,
    }));
    await db.orm.insert(issue).values(rows);
    const started = performance.now();
    const counts = await tick(db, t.team.id, '2027-04-19T00:00:00Z');
    const ms = Math.round(performance.now() - started);
    console.info(`[cycles/tick.test] 1,000 issues rolled over in ${ms} ms`);
    expect(counts.rolledOver).toBe(1000);
    expect(ms).toBeLessThan(2000);
    const left = await db.orm
      .select({ n: sql<number>`count(*)::int` })
      .from(issue)
      .where(and(eq(issue.teamId, t.team.id), eq(issue.cycleId, c1.id)));
    expect(left[0]?.n).toBe(0);
  });
});

describe.skipIf(!databaseUrl)('the tick over many teams', () => {
  const getDb = useSharedDatabase();

  it('100 teams with nothing due: one indexed query, under 200 ms', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const rows = Array.from({ length: 100 }, (_, i) => ({
      workspaceId: f.workspaceId,
      key: `T${i}`,
      name: `Team ${i}`,
      cyclesEnabled: true,
      cycleWeeks: 1,
    }));
    await db.orm.insert(team).values(rows);
    const teamIds = (
      await db.orm.select({ id: team.id }).from(team).where(eq(team.workspaceId, f.workspaceId))
    ).map((r) => r.id);
    // The first run plans every team (100 x 3 cycles); the second, at the same instant, finds nothing due.
    const first = await tickCycles(db.orm, at('2027-04-07T10:00:00Z'), { teamIds, log: () => {} });
    expect(first).toMatchObject({ teams: 100, created: 300 }); // the two teams of the fixture have cycles off
    const spy = spyOnPool(db.pool);
    const started = performance.now();
    const second = await tickCycles(db.orm, at('2027-04-07T10:00:00Z'), { teamIds, log: () => {} });
    const ms = Math.round(performance.now() - started);
    spy.stop();
    const statements = spy.statements.map((s) => s.text);
    console.info(
      `[cycles/tick.test] 100 teams with nothing due: ${ms} ms, ${statements.length} statement(s)`,
    );
    expect(second).toEqual(ZERO);
    expect(statements).toHaveLength(1);
    expect(ms).toBeLessThan(200);
  });
});
