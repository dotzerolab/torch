// The cycle calls without HTTP: list, read, rename and complete early, on an injected clock.
import { auditLog, cycle, event, issue, team } from '@torch/shared/db/schema';
import { and, asc, eq, like } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { completeCycle, getCycle, listCycles, renameCycle } from './service.ts';
import { tickCycles } from './tick.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[cycles/service.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const at = (value: string) => new Date(value);
const iso = (d: Date | null | undefined) => (d ? d.toISOString().replace('.000Z', 'Z') : null);

describe.skipIf(!databaseUrl)('the cycle service', () => {
  const getDb = useSharedDatabase();
  let keySerial = 0;

  /** A one-week UTC team with cycle 1 running (2026-01-12 .. 2026-01-19) and cycles 2 and 3 to come. */
  async function running() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await freshTeam(db, f, `V${++keySerial}`);
    await db.orm
      .update(team)
      .set({ cyclesEnabled: true, cycleWeeks: 1 })
      .where(eq(team.id, made.team.id));
    const tick = (now: string) =>
      tickCycles(db.orm, at(now), { teamIds: [made.team.id], log: () => {} });
    await tick('2026-01-07T10:00:00Z');
    await tick('2026-01-12T00:00:00Z');
    const rows = await db.orm
      .select()
      .from(cycle)
      .where(eq(cycle.teamId, made.team.id))
      .orderBy(asc(cycle.number));
    const [c1, c2, c3] = rows;
    if (!c1 || !c2 || !c3) throw new Error('cycles missing');
    return { db, f, ...made, c1, c2, c3, tick, owner: await actorOf(db, f, 'owner') };
  }

  const cycleRow = async (w: Awaited<ReturnType<typeof running>>, id: string) =>
    (await w.db.orm.select().from(cycle).where(eq(cycle.id, id)))[0];

  it('lists the cycles of a team, filtered by state, oldest first; a hidden team is 404', async () => {
    const w = await running();
    const all = await listCycles(w.db.orm, w.owner, w.team.id);
    expect(all.ok && all.value.map((c) => [c.number, c.state])).toEqual([
      [1, 'active'],
      [2, 'upcoming'],
      [3, 'upcoming'],
    ]);
    const upcoming = await listCycles(w.db.orm, w.owner, w.team.id, 'upcoming');
    expect(upcoming.ok && upcoming.value.map((c) => c.number)).toEqual([2, 3]);
    const none = await listCycles(w.db.orm, w.owner, w.team.id, 'completed');
    expect(none.ok && none.value).toEqual([]);
    // The answer never says in which zone a cycle was planned.
    expect(all.ok && Object.keys(all.value[0] ?? {}).sort()).toEqual(
      [
        'completedAt',
        'endsAt',
        'id',
        'name',
        'number',
        'startedAt',
        'startsAt',
        'state',
        'teamId',
      ].sort(),
    );
    const f = w.f;
    const outsider = await actorOf(w.db, f, 'admin'); // the admin is not in the private OPS team
    expect(await listCycles(w.db.orm, outsider, f.teams.ops.id)).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await listCycles(w.db.orm, w.owner, 'nope')).toMatchObject({ ok: false, status: 404 });
  });

  it('reads one cycle with its stats', async () => {
    const w = await running();
    const got = await getCycle(w.db.orm, w.owner, w.c1.id, { now: at('2026-01-13T12:00:00Z') });
    expect(got.ok && got.value.cycle).toMatchObject({ id: w.c1.id, number: 1, state: 'active' });
    expect(got.ok && got.value.stats.cycleId).toBe(w.c1.id);
    expect(await getCycle(w.db.orm, w.owner, 'nope')).toMatchObject({ ok: false, status: 404 });
  });

  it('rename to blank is 400, a name is trimmed and kept, a guest is 403', async () => {
    const w = await running();
    for (const bad of ['', '   ', 'x'.repeat(81)]) {
      expect(await renameCycle(w.db.orm, w.owner, w.c1.id, { name: bad })).toMatchObject({
        ok: false,
        code: 'invalid_input',
        status: 400,
      });
    }
    expect(await renameCycle(w.db.orm, w.owner, w.c1.id, { name: '  Spring  ' })).toMatchObject({
      ok: true,
    });
    expect((await cycleRow(w, w.c1.id))?.name).toBe('Spring');
    const guest = await actorOf(w.db, w.f, 'guest');
    expect(await renameCycle(w.db.orm, guest, w.c1.id, { name: 'Mine' })).toMatchObject({
      ok: false,
      code: 'forbidden',
      status: 403,
    });
    expect((await cycleRow(w, w.c1.id))?.name).toBe('Spring');
  });

  it('complete early moves issues to the next cycle and the next starts at the same instant', async () => {
    const w = await running();
    const open = await makeIssue(w.db, w.f, w.team.id, 'Unfinished', {
      stateId: w.stateId('started'),
      cycleId: w.c1.id,
    });
    const done = await makeIssue(w.db, w.f, w.team.id, 'Finished', {
      stateId: w.stateId('completed'),
      cycleId: w.c1.id,
    });
    const now = at('2026-01-14T15:30:00Z');
    expect(await completeCycle(w.db.orm, w.owner, w.c1.id, { now })).toMatchObject({ ok: true });

    const [first, second, third, fourth] = await w.db.orm
      .select()
      .from(cycle)
      .where(eq(cycle.teamId, w.team.id))
      .orderBy(asc(cycle.number));
    expect(iso(first?.endsAt)).toBe('2026-01-14T15:30:00Z');
    expect(iso(first?.completedAt)).toBe('2026-01-14T15:30:00Z');
    expect(iso(second?.startsAt)).toBe('2026-01-14T15:30:00Z');
    expect(iso(second?.startedAt)).toBe('2026-01-14T15:30:00Z');
    expect(iso(second?.endsAt)).toBe('2026-01-26T00:00:00Z'); // keeps its own end
    expect(third?.startedAt).toBeNull();
    expect(fourth?.number).toBe(4); // the upcoming ones are topped up
    // Contiguous, no gap, no overlap.
    expect(iso(second?.startsAt)).toBe(iso(first?.endsAt));
    expect(iso(third?.startsAt)).toBe(iso(second?.endsAt));

    const [moved] = await w.db.orm.select().from(issue).where(eq(issue.id, open.id));
    const [stayed] = await w.db.orm.select().from(issue).where(eq(issue.id, done.id));
    expect(moved?.cycleId).toBe(second?.id);
    expect(stayed?.cycleId).toBe(first?.id);

    const events = await w.db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, w.f.workspaceId), like(event.type, 'cycle.%')))
      .orderBy(asc(event.ord));
    expect(events.map((e) => [e.type, e.subjectId])).toEqual([
      ['cycle.started', first?.id],
      ['cycle.completed', first?.id],
      ['cycle.started', second?.id],
    ]);
    const audit = await w.db.orm
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.workspaceId, w.f.workspaceId),
          eq(auditLog.action, 'cycle.completed_early'),
        ),
      );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorMemberId: w.f.members.owner.id,
      targetType: 'cycle',
      targetId: first?.id,
      metadata: { number: 1, rolledOver: 1 },
    });

    // The scheduler has nothing left to do at that instant, and carries on from there.
    expect(await w.tick('2026-01-14T15:30:00Z')).toMatchObject({ teams: 0, closed: 0, started: 0 });
  });

  it('completing a cycle twice is 409 and writes one event', async () => {
    const w = await running();
    const now = at('2026-01-14T15:30:00Z');
    expect(await completeCycle(w.db.orm, w.owner, w.c1.id, { now })).toMatchObject({ ok: true });
    const again = await completeCycle(w.db.orm, w.owner, w.c1.id, {
      now: at('2026-01-14T15:31:00Z'),
    });
    expect(again).toMatchObject({ ok: false, code: 'cycle_not_active', status: 409 });
    const completed = await w.db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, w.f.workspaceId), eq(event.type, 'cycle.completed')));
    expect(completed).toHaveLength(1);
    // A cycle that has not started is not running either.
    expect(await completeCycle(w.db.orm, w.owner, w.c3.id, { now })).toMatchObject({
      ok: false,
      code: 'cycle_not_active',
    });
  });

  it('a guest is 403 and nothing changes; a hidden team is 404', async () => {
    const w = await running();
    const guest = await actorOf(w.db, w.f, 'guest');
    expect(await completeCycle(w.db.orm, guest, w.c1.id)).toMatchObject({ ok: false, status: 403 });
    const admin = await actorOf(w.db, w.f, 'admin');
    const [hidden] = await w.db.orm
      .insert(cycle)
      .values({
        workspaceId: w.f.workspaceId,
        teamId: w.f.teams.ops.id,
        number: 1,
        startsAt: at('2026-01-12T00:00:00Z'),
        endsAt: at('2026-01-19T00:00:00Z'),
        timezone: 'UTC',
        startedAt: at('2026-01-12T00:00:00Z'),
      })
      .returning();
    expect(await completeCycle(w.db.orm, admin, hidden?.id ?? '')).toMatchObject({
      ok: false,
      status: 404,
    });
    expect((await cycleRow(w, w.c1.id))?.completedAt).toBeNull();
  });

  it('with an Idempotency-Key the second call is answered again, marked, and writes nothing; another cycle with that key is 422', async () => {
    const w = await running();
    const now = at('2026-01-14T15:30:00Z');
    const first = await completeCycle(w.db.orm, w.owner, w.c1.id, { now, idempotencyKey: 'k-1' });
    expect(first).toMatchObject({ ok: true });
    const replay = await completeCycle(w.db.orm, w.owner, w.c1.id, { now, idempotencyKey: 'k-1' });
    expect(replay).toMatchObject({ ok: true, replayed: true });
    expect(replay.ok && first.ok && replay.value.txid).toBe(first.ok ? first.value.txid : -1);
    const completed = await w.db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, w.f.workspaceId), eq(event.type, 'cycle.completed')));
    expect(completed).toHaveLength(1);
    expect(
      await completeCycle(w.db.orm, w.owner, w.c2.id, { now, idempotencyKey: 'k-1' }),
    ).toMatchObject({ ok: false, code: 'idempotency_key_reused', status: 422 });
  });

  it('completing a cycle whose end has already passed closes it as it is and never makes it last longer', async () => {
    const w = await running();
    const late = at('2026-01-20T08:00:00Z'); // the scheduler has not run since 2026-01-19T00:00:00Z
    expect(await completeCycle(w.db.orm, w.owner, w.c1.id, { now: late })).toMatchObject({
      ok: true,
    });
    const first = await cycleRow(w, w.c1.id);
    expect(iso(first?.endsAt)).toBe('2026-01-19T00:00:00Z');
    expect(iso(first?.completedAt)).toBe('2026-01-20T08:00:00Z');
    const second = await cycleRow(w, w.c2.id);
    expect(iso(second?.startsAt)).toBe('2026-01-19T00:00:00Z');
    expect(second?.startedAt).not.toBeNull();
  });

  it('with cycles off the cycle closes and its issues leave it', async () => {
    const w = await running();
    const row = await makeIssue(w.db, w.f, w.team.id, 'Unfinished', {
      stateId: w.stateId('started'),
      cycleId: w.c1.id,
    });
    await w.db.orm.update(team).set({ cyclesEnabled: false }).where(eq(team.id, w.team.id));
    expect(
      await completeCycle(w.db.orm, w.owner, w.c1.id, { now: at('2026-01-14T15:30:00Z') }),
    ).toMatchObject({ ok: true });
    const [now] = await w.db.orm.select().from(issue).where(eq(issue.id, row.id));
    expect(now?.cycleId).toBeNull();
    expect((await cycleRow(w, w.c2.id))?.startedAt).toBeNull();
  });
});
