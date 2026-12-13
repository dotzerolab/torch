// The tick against itself and against people editing issues: real transactions racing each other. A trigger that sleeps
// when a cycle is closed holds the tick open right where its locks are all taken, so the other side is certain to
// arrive in the window; the plain rounds below race the two with no help and repeat it on fresh teams.
import { cycle, issue, team } from '@torch/shared/db/schema';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { createWorkspaceFixture, pgErrorCode, type WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { tickCycles } from './tick.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[cycles/tick.race.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (value: string) => new Date(value);
const END = '2027-04-19T00:00:00Z'; // the end of the first one-week cycle below

describe.skipIf(!databaseUrl)('the cycle tick under concurrency', () => {
  const getDb = useSharedDatabase();
  let keySerial = 0;

  /** A team whose first cycle (04-12 .. 04-19) is running and whose second one is next. */
  async function running(db: Db, f: WorkspaceFixture) {
    const made = await freshTeam(db, f, `R${++keySerial}`);
    await db.orm
      .update(team)
      .set({ cyclesEnabled: true, cycleWeeks: 1 })
      .where(eq(team.id, made.team.id));
    const log: string[] = [];
    const tick = (now: string) =>
      tickCycles(db.orm, at(now), { teamIds: [made.team.id], log: (line) => log.push(line) });
    await tick('2027-04-07T10:00:00Z');
    await tick('2027-04-12T00:00:00Z');
    const [c1, c2] = await db.orm
      .select()
      .from(cycle)
      .where(eq(cycle.teamId, made.team.id))
      .orderBy(asc(cycle.number));
    if (!c1 || !c2) throw new Error('cycles missing');
    log.length = 0;
    return { ...made, c1, c2, tick, log };
  }

  /** Makes closing a cycle take 0.4 s, with the cycle row and every issue row already locked. */
  async function slowClose(db: Db) {
    await db.pool.query(
      `create or replace function slow_close() returns trigger language plpgsql as
       $$ begin
         if new.completed_at is not null and old.completed_at is null then perform pg_sleep(0.4); end if;
         return new;
       end $$`,
    );
    await db.pool.query(
      'create trigger slow_close before update on cycle for each row execute function slow_close()',
    );
  }
  const fastClose = (db: Db) => db.pool.query('drop trigger if exists slow_close on cycle');

  async function waitUntilAsleep(db: Db) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { rowCount } = await db.pool.query(
        `select 1 from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'`,
      );
      if (rowCount) return;
      await sleep(5);
    }
    throw new Error('the tick never reached the slowed close');
  }

  it('two ticks at the same now in parallel: one wins, the other skips the locked team, counts add up to a single run', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = await running(db, f);
    for (let i = 0; i < 4; i++) {
      const row = await makeIssue(db, f, w.team.id, `Open ${i}`, { stateId: w.stateId('started') });
      await db.orm.update(issue).set({ cycleId: w.c1.id }).where(eq(issue.id, row.id));
    }
    await slowClose(db);
    try {
      const first = w.tick(END);
      await waitUntilAsleep(db);
      const second = await w.tick(END); // the team is held: it is skipped, not waited for
      expect(second).toEqual({
        teams: 0,
        started: 0,
        closed: 0,
        created: 0,
        rolledOver: 0,
        days: 0,
      });
      expect(await first).toEqual({
        teams: 1,
        started: 1,
        closed: 1,
        created: 1,
        rolledOver: 4,
        days: 7,
      });
    } finally {
      await fastClose(db);
    }
    expect(w.log).toEqual([]);
    // A third run, now that the first has committed, has nothing left to do.
    expect(await w.tick(END)).toEqual({
      teams: 0,
      started: 0,
      closed: 0,
      created: 0,
      rolledOver: 0,
      days: 0,
    });
  });

  it('two ticks at the same now racing with no help: counts add up to a single run, every round', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    for (let round = 0; round < 6; round++) {
      const w = await running(db, f);
      const row = await makeIssue(db, f, w.team.id, `Open ${round}`, {
        stateId: w.stateId('started'),
      });
      await db.orm.update(issue).set({ cycleId: w.c1.id }).where(eq(issue.id, row.id));
      const [a, b] = await Promise.all([w.tick(END), w.tick(END)]);
      const sum = (key: 'started' | 'closed' | 'created' | 'rolledOver' | 'days') =>
        (a?.[key] ?? 0) + (b?.[key] ?? 0);
      expect(
        {
          started: sum('started'),
          closed: sum('closed'),
          created: sum('created'),
          rolledOver: sum('rolledOver'),
          days: sum('days'),
        },
        `round ${round}`,
      ).toEqual({ started: 1, closed: 1, created: 1, rolledOver: 1, days: 7 });
      expect(w.log).toEqual([]);
    }
  });

  /** What people do: assign to the closing cycle, move an issue that is in it to the next one, or take it out. */
  async function prepare(db: Db, f: WorkspaceFixture, w: Awaited<ReturnType<typeof running>>) {
    const inFirst: string[] = [];
    for (let i = 0; i < 20; i++) {
      const row = await makeIssue(db, f, w.team.id, `Placed ${i}`, {
        stateId: w.stateId(i % 2 ? 'started' : 'unstarted'),
      });
      await db.orm.update(issue).set({ cycleId: w.c1.id }).where(eq(issue.id, row.id));
      inFirst.push(row.id);
    }
    const loose: string[] = [];
    for (let i = 0; i < 30; i++) {
      loose.push(
        (await makeIssue(db, f, w.team.id, `Loose ${i}`, { stateId: w.stateId('backlog') })).id,
      );
    }
    return [
      ...loose.map((id) => ({ id, to: w.c1.id })), // 30 assigns to the cycle that is closing
      ...inFirst.slice(0, 10).map((id) => ({ id, to: w.c2.id })), // 10 moves out of it to the next
      ...inFirst.slice(10).map((id) => ({ id, to: null as string | null })), // 10 removals from it
    ];
  }

  async function fire(db: Db, f: WorkspaceFixture, attempts: { id: string; to: string | null }[]) {
    const owner = await actorOf(db, f, 'owner');
    const results = await Promise.all(
      attempts.map(async (a) => {
        try {
          return { ...a, result: await updateIssue(db.orm, owner, a.id, { cycleId: a.to }) };
        } catch (error) {
          return { ...a, thrown: error };
        }
      }),
    );
    return { results };
  }

  async function assertLive(
    db: Db,
    w: Awaited<ReturnType<typeof running>>,
    outcome: Awaited<ReturnType<typeof fire>>,
  ) {
    // Nothing a caller sees is a lock failure: every answer is an answer, and none is a thrown database error.
    for (const r of outcome.results) {
      const code =
        'thrown' in r ? (databaseErrorInfo(r.thrown).code ?? pgErrorCode(r.thrown)) : undefined;
      expect(code, 'a database error reached a caller').toBeUndefined();
      expect('thrown' in r, 'a call threw').toBe(false);
      if ('result' in r && r.result && !r.result.ok) {
        expect(r.result.code).toBe('cycle_closed');
      }
    }
    // The tick itself never needed a second try either: its lock order has no cycle of waits.
    expect(w.log, 'the tick was run again after a deadlock or a failure to serialize').toEqual([]);
    const rows = await db.orm
      .select({ id: issue.id, cycleId: issue.cycleId })
      .from(issue)
      .where(eq(issue.teamId, w.team.id));
    const [closed] = await db.orm.select().from(cycle).where(eq(cycle.id, w.c1.id));
    expect(closed?.completedAt).not.toBeNull();
    // None is left in the closed cycle; each one is in the live cycle, or in none (removed, or refused with 409).
    expect(rows.filter((r) => r.cycleId === w.c1.id)).toEqual([]);
    for (const r of rows) expect([w.c2.id, null]).toContain(r.cycleId);
    // Every assign that was accepted ended up in the next cycle; every one that was refused is in none.
    for (const r of outcome.results) {
      if (!('result' in r) || !r.result) continue;
      const now = rows.find((x) => x.id === r.id)?.cycleId;
      if (r.to === w.c1.id)
        expect(now, r.result.ok ? 'accepted' : 'refused').toBe(r.result.ok ? w.c2.id : null);
      if (r.to === w.c2.id) expect(now).toBe(w.c2.id);
      if (r.to === null) expect(now).toBeNull();
    }
    const live = await db.orm
      .select({ id: cycle.id })
      .from(cycle)
      .where(and(eq(cycle.teamId, w.team.id), isNotNull(cycle.startedAt)));
    expect(live.length).toBeGreaterThanOrEqual(2);
  }

  it('50 assigns to the cycle while it closes (the tick held open): every issue ends in a live cycle or got 409 cycle_closed, none in a closed cycle, no 40P01 or 40001 reached a caller', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = await running(db, f);
    const attempts = await prepare(db, f, w);
    await slowClose(db);
    try {
      const tick = w.tick(END);
      await waitUntilAsleep(db);
      const outcome = await fire(db, f, attempts);
      const counts = await tick;
      expect(counts).toMatchObject({ teams: 1, closed: 1, started: 1 });
      await assertLive(db, w, outcome);
      // The slow close held the cycle: every assign that arrived meanwhile was refused.
      const toFirst = outcome.results.filter((r) => r.to === w.c1.id);
      expect(toFirst.every((r) => 'result' in r && r.result && !r.result.ok)).toBe(true);
    } finally {
      await fastClose(db);
    }
  });

  it('50 assigns racing the tick with no help, the tick starting before, with and after them, on fresh teams', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    // Offsets of the tick against the people, in ms: negative = the tick leads.
    for (const offset of [-20, -5, 0, 2, 5, 10, 20, 40]) {
      const w = await running(db, f);
      const attempts = await prepare(db, f, w);
      const [counts, outcome] = await Promise.all([
        sleep(Math.max(0, -offset)).then(() => w.tick(END)),
        sleep(Math.max(0, offset)).then(() => fire(db, f, attempts)),
      ]);
      expect(outcome.results, `offset ${offset}`).toHaveLength(50);
      expect(counts.closed, `offset ${offset}`).toBe(1);
      await assertLive(db, w, outcome);
    }
  }, 60_000);

  /**
   * Runs `update` (a person's change) and pauses it for 0.6 s right before the statement `holdBefore` matches, so that
   * the person holds what they have taken so far while the tick starts. Resolves once the tick is done.
   */
  async function overlapping(
    db: Db,
    w: Awaited<ReturnType<typeof running>>,
    holdBefore: (text: string) => boolean,
    update: () => Promise<unknown>,
  ) {
    const spy = spyOnPool(db.pool, {
      before: async (text, run) => {
        if (holdBefore(text)) await run('select pg_sleep(0.6)');
      },
    });
    try {
      const person = update();
      await waitUntilAsleep(db);
      const counts = await w.tick(END);
      return { counts, answer: await person };
    } finally {
      spy.stop();
    }
  }

  it('an issue being moved to the next cycle when the tick closes the first: the tick waits for it, nobody deadlocks', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = await running(db, f);
    const row = await makeIssue(db, f, w.team.id, 'Being moved', { stateId: w.stateId('started') });
    await db.orm.update(issue).set({ cycleId: w.c1.id }).where(eq(issue.id, row.id));
    const owner = await actorOf(db, f, 'owner');
    const { counts, answer } = await overlapping(
      db,
      w,
      (text) => /from "cycle"/.test(text) && /for share/i.test(text),
      () => updateIssue(db.orm, owner, row.id, { cycleId: w.c2.id }),
    );
    expect(answer).toMatchObject({ ok: true });
    expect(counts).toMatchObject({ teams: 1, closed: 1, started: 1 });
    expect(w.log).toEqual([]);
    const [now] = await db.orm.select().from(issue).where(eq(issue.id, row.id));
    expect(now?.cycleId).toBe(w.c2.id);
  });

  it('an issue assigned to the closing cycle by a transaction that has not committed when the tick takes the cycle: the second select finds it and it moves on', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = await running(db, f);
    const row = await makeIssue(db, f, w.team.id, 'Arrives late', {
      stateId: w.stateId('started'),
    });
    const owner = await actorOf(db, f, 'owner');
    const { counts, answer } = await overlapping(
      db,
      w,
      (text) => /insert into "issue_activity"/.test(text),
      () => updateIssue(db.orm, owner, row.id, { cycleId: w.c1.id }),
    );
    // The assignment took the cycle row `for share` first, so the tick waited for it, then moved the issue it brought.
    expect(answer).toMatchObject({ ok: true });
    expect(counts).toMatchObject({ teams: 1, closed: 1, rolledOver: 1 });
    expect(w.log).toEqual([]);
    const [now] = await db.orm.select().from(issue).where(eq(issue.id, row.id));
    expect(now?.cycleId).toBe(w.c2.id);
  });
});
