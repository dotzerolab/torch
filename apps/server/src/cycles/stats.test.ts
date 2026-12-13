// The numbers behind the cycle charts: the recorded days plus today, the unit, the summary and the states.
import { cycle, issue, team } from '@torch/shared/db/schema';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { cycleStats } from './stats.ts';
import { tickCycles } from './tick.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[cycles/stats.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const at = (value: string) => new Date(value);

describe.skipIf(!databaseUrl)('cycle stats', () => {
  const getDb = useSharedDatabase();
  let keySerial = 0;

  /**
   * A team whose first cycle runs from Monday 2026-01-12 (one week, UTC). The clock of the tick is injected; the history
   * of an edit carries the real clock, which is later than every instant used here.
   */
  async function running() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await freshTeam(db, f, `S${++keySerial}`);
    await db.orm
      .update(team)
      .set({ cyclesEnabled: true, cycleWeeks: 1 })
      .where(eq(team.id, made.team.id));
    const tick = (now: string) =>
      tickCycles(db.orm, at(now), { teamIds: [made.team.id], log: () => {} });
    await tick('2026-01-07T10:00:00Z');
    await tick('2026-01-12T00:00:00Z');
    const [c1, c2] = await db.orm
      .select()
      .from(cycle)
      .where(eq(cycle.teamId, made.team.id))
      .orderBy(asc(cycle.number));
    if (!c1 || !c2) throw new Error('cycles missing');
    return { db, f, ...made, c1, c2, tick };
  }

  const inCycle = (
    w: Awaited<ReturnType<typeof running>>,
    title: string,
    over: Parameters<typeof makeIssue>[4] = {},
  ) =>
    makeIssue(w.db, w.f, w.team.id, title, {
      stateId: w.stateId('started'),
      cycleId: w.c1.id,
      ...over,
    });

  async function statsOf(
    db: Db,
    f: WorkspaceFixture,
    who: 'owner' | 'admin' | 'guest',
    cycleId: string,
    now: string,
  ) {
    return cycleStats(db.orm, await actorOf(db, f, who), cycleId, { now: at(now) });
  }

  const ok = <T>(r: { ok: true; value: T } | { ok: false; code: string }): T => {
    if (!r.ok) throw new Error(`refused: ${r.code}`);
    return r.value;
  };

  it('a scope change after start (2 added, 1 removed) shows in added/removed and in the day series', async () => {
    const w = await running();
    const first = await inCycle(w, 'In at the start 1');
    await inCycle(w, 'In at the start 2');
    await inCycle(w, 'In at the start 3');
    await w.tick('2026-01-13T00:05:00Z'); // records 2026-01-12: three in scope

    const late1 = await makeIssue(w.db, w.f, w.team.id, 'Added later 1', {
      stateId: w.stateId('backlog'),
    });
    const late2 = await makeIssue(w.db, w.f, w.team.id, 'Added later 2', {
      stateId: w.stateId('backlog'),
    });
    const owner = await actorOf(w.db, w.f, 'owner');
    for (const row of [late1, late2]) {
      expect(await updateIssue(w.db.orm, owner, row.id, { cycleId: w.c1.id })).toMatchObject({
        ok: true,
      });
    }
    expect(await updateIssue(w.db.orm, owner, first.id, { cycleId: null })).toMatchObject({
      ok: true,
    });
    await w.tick('2026-01-14T00:05:00Z'); // records 2026-01-13: four in scope

    const stats = ok(await statsOf(w.db, w.f, 'owner', w.c1.id, '2026-01-14T12:00:00Z'));
    expect(stats.cycleId).toBe(w.c1.id);
    expect(stats.unit).toBe('count');
    expect(stats.days.map((d) => [d.day, d.scope, d.completed])).toEqual([
      ['2026-01-12', 3, 0],
      ['2026-01-13', 4, 0],
      ['2026-01-14', 4, 0], // today, read live
    ]);
    expect(stats.summary).toEqual({
      scopeAtStart: 3,
      added: 2,
      removed: 1,
      completed: 0,
      rolledOverIn: 0,
      rolledOverOut: 0,
      remaining: 4,
    });
    expect(stats.byState).toEqual(
      [
        { stateType: 'started', count: 2, points: 0 },
        { stateType: 'backlog', count: 2, points: 0 },
      ].sort((a, b) => a.stateType.localeCompare(b.stateType)),
    );
  });

  it('half the issues estimated: points series sums estimates, count series counts all, unit is points', async () => {
    const w = await running();
    await inCycle(w, 'Two points', { estimate: 3 });
    await inCycle(w, 'Five points', { estimate: 5, stateId: w.stateId('completed') });
    await inCycle(w, 'No estimate 1');
    await inCycle(w, 'No estimate 2', { stateId: w.stateId('completed') });
    await w.tick('2026-01-13T00:05:00Z');

    const stats = ok(await statsOf(w.db, w.f, 'owner', w.c1.id, '2026-01-13T12:00:00Z'));
    expect(stats.unit).toBe('points');
    expect(stats.days[0]).toEqual({
      day: '2026-01-12',
      scope: 8,
      completed: 5,
      scopeCount: 4,
      completedCount: 2,
    });
    expect(stats.days.at(-1)).toMatchObject({
      day: '2026-01-13',
      scope: 8,
      completed: 5,
      scopeCount: 4,
      completedCount: 2,
    });
    expect(stats.summary).toMatchObject({ scopeAtStart: 4, completed: 2, remaining: 2 }); // issues, not points
    expect(stats.byState.find((s) => s.stateType === 'started')).toEqual({
      stateType: 'started',
      count: 2,
      points: 3,
    });
    expect(stats.byState.find((s) => s.stateType === 'completed')).toEqual({
      stateType: 'completed',
      count: 2,
      points: 5,
    });
  });

  it('no estimates: unit is count', async () => {
    const w = await running();
    await inCycle(w, 'Plain 1');
    await inCycle(w, 'Plain 2', { stateId: w.stateId('completed') });
    await w.tick('2026-01-13T00:05:00Z');
    const stats = ok(await statsOf(w.db, w.f, 'owner', w.c1.id, '2026-01-13T12:00:00Z'));
    expect(stats.unit).toBe('count');
    expect(stats.days[0]).toMatchObject({
      scope: 2,
      completed: 1,
      scopeCount: 2,
      completedCount: 1,
    });
  });

  it('archived and rolled-out issues leave the scope of the old cycle from the day they left', async () => {
    const w = await running();
    const stays = await inCycle(w, 'Stays');
    const archived = await inCycle(w, 'Gets archived');
    const moved = await inCycle(w, 'Moves on');
    await w.tick('2026-01-13T00:05:00Z'); // 2026-01-12: three
    await w.db.orm
      .update(issue)
      .set({ archivedAt: at('2026-01-13T09:00:00Z') })
      .where(eq(issue.id, archived.id));
    await w.tick('2026-01-14T00:05:00Z'); // 2026-01-13: two (the archived one is out)
    const owner = await actorOf(w.db, w.f, 'owner');
    expect(await updateIssue(w.db.orm, owner, moved.id, { cycleId: w.c2.id })).toMatchObject({
      ok: true,
    });
    await w.tick('2026-01-15T00:05:00Z'); // 2026-01-14: one (the moved one is out)

    const stats = ok(await statsOf(w.db, w.f, 'owner', w.c1.id, '2026-01-15T12:00:00Z'));
    expect(stats.days.map((d) => [d.day, d.scopeCount])).toEqual([
      ['2026-01-12', 3],
      ['2026-01-13', 2],
      ['2026-01-14', 1],
      ['2026-01-15', 1],
    ]);
    expect(stats.summary).toMatchObject({ scopeAtStart: 2, removed: 1 });
    void stays;
  });

  it('at the end of the cycle the rollover shows as rolledOverOut and as rolledOverIn of the next cycle', async () => {
    const w = await running();
    await inCycle(w, 'Done', { stateId: w.stateId('completed') });
    await inCycle(w, 'Open 1');
    await inCycle(w, 'Open 2');
    await w.tick('2026-01-19T00:00:00Z');
    const old = ok(await statsOf(w.db, w.f, 'owner', w.c1.id, '2026-01-20T00:00:00Z'));
    expect(old.summary).toMatchObject({
      completed: 1,
      rolledOverOut: 2,
      remaining: 2,
      scopeAtStart: 3,
    });
    expect(old.days).toHaveLength(7);
    const next = ok(await statsOf(w.db, w.f, 'owner', w.c2.id, '2026-01-20T00:00:00Z'));
    expect(next.summary).toMatchObject({ rolledOverIn: 2, added: 0, scopeAtStart: 2 });
  });

  it("a completed cycle's series does not change when issues are edited later", async () => {
    const w = await running();
    const a = await inCycle(w, 'A', { estimate: 2, stateId: w.stateId('completed') });
    await inCycle(w, 'B', { estimate: 3 });
    await w.tick('2026-01-19T00:00:00Z');
    const before = ok(await statsOf(w.db, w.f, 'owner', w.c1.id, '2026-02-02T00:00:00Z'));
    const owner = await actorOf(w.db, w.f, 'owner');
    expect(await updateIssue(w.db.orm, owner, a.id, { estimate: 40 })).toMatchObject({ ok: true });
    await w.db.orm
      .update(issue)
      .set({ archivedAt: at('2026-01-25T00:00:00Z') })
      .where(eq(issue.id, a.id));
    const after = ok(await statsOf(w.db, w.f, 'owner', w.c1.id, '2026-02-02T00:00:00Z'));
    expect(after.days).toEqual(before.days);
    expect(after.summary).toEqual(before.summary);
    expect(after.unit).toBe(before.unit);
  });

  it("a person who cannot see the team gets 404, a bad id too, and another workspace's cycle", async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const [hidden] = await db.orm
      .insert(cycle)
      .values({
        workspaceId: f.workspaceId,
        teamId: f.teams.ops.id,
        number: 1,
        startsAt: at('2026-01-12T00:00:00Z'),
        endsAt: at('2026-01-19T00:00:00Z'),
        timezone: 'UTC',
        startedAt: at('2026-01-12T00:00:00Z'),
      })
      .returning();
    if (!hidden) throw new Error('cycle insert returned no row');
    for (const who of ['admin', 'guest'] as const) {
      const r = await statsOf(db, f, who, hidden.id, '2026-01-13T00:00:00Z');
      expect(r).toMatchObject({ ok: false, code: 'not_found', status: 404 });
    }
    expect((await statsOf(db, f, 'owner', hidden.id, '2026-01-13T00:00:00Z')).ok).toBe(true);
    expect(await statsOf(db, f, 'owner', 'not-a-uuid', '2026-01-13T00:00:00Z')).toMatchObject({
      ok: false,
      status: 404,
    });
    const other = await createWorkspaceFixture(db.orm);
    expect(await statsOf(db, other, 'owner', hidden.id, '2026-01-13T00:00:00Z')).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});
