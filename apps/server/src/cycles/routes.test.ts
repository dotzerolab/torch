// The cycle routes over HTTP: shapes, statuses, headers. Who may do what is the permission matrix's job.
import { cycle, team } from '@torch/shared/db/schema';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { freshTeam } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { tickCycles } from './tick.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[cycles/routes.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('the cycle routes', () => {
  const getDb = useSharedDatabase();
  let keySerial = 0;

  async function running() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await freshTeam(db, f, `H${++keySerial}`);
    await db.orm
      .update(team)
      .set({ cyclesEnabled: true, cycleWeeks: 1 })
      .where(eq(team.id, made.team.id));
    // The routes read the clock of the process; cycles that began a while ago are running now (the first ends and the
    // next two follow, as the scheduler made them).
    for (const now of ['2026-01-07T10:00:00Z', '2026-01-12T00:00:00Z']) {
      await tickCycles(db.orm, new Date(now), { teamIds: [made.team.id], log: () => {} });
    }
    const cycles = await db.orm
      .select()
      .from(cycle)
      .where(eq(cycle.teamId, made.team.id))
      .orderBy(asc(cycle.number));
    const t = createAuthTestApp(db);
    const as = async (who: 'owner' | 'member' | 'guest') =>
      (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
    const base = `/api/w/${f.workspaceId}`;
    return { db, f, team: made.team, cycles, t, as, base };
  }

  it('answer 401 without a cookie, with a garbage cookie and with a bearer token', async () => {
    const w = await running();
    const token = await makeServiceToken(w.db, w.f, {});
    const [c1] = w.cycles;
    const paths: [string, string, unknown?][] = [
      ['GET', `${w.base}/teams/${w.team.id}/cycles`],
      ['GET', `${w.base}/cycles/${c1?.id}`],
      ['PATCH', `${w.base}/cycles/${c1?.id}`, { name: 'A' }],
      ['POST', `${w.base}/cycles/${c1?.id}/complete`],
    ];
    for (const [method, path, body] of paths) {
      for (const cookie of [undefined, 'sid=not-a-token']) {
        expect(
          (await w.t.request(method, path, body, { cookie })).status,
          `${method} ${path}`,
        ).toBe(401);
      }
      const bearer = await w.t.request(method, path, body, {
        headers: { authorization: `Bearer ${token.secret}` },
      });
      expect(bearer.status, `${method} ${path} with a token`).toBe(401);
    }
  });

  it('list: the cycles of the team, no-store, state filter, 400 for an unknown state', async () => {
    const w = await running();
    const cookie = await w.as('guest');
    const res = await w.t.request('GET', `${w.base}/teams/${w.team.id}/cycles`, undefined, {
      cookie,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { cycles: { number: number; state: string }[] };
    expect(body.cycles.map((c) => [c.number, c.state])).toEqual([
      [1, 'active'],
      [2, 'upcoming'],
      [3, 'upcoming'],
    ]);
    const active = await w.t.request(
      'GET',
      `${w.base}/teams/${w.team.id}/cycles?state=active`,
      undefined,
      { cookie },
    );
    expect(((await active.json()) as { cycles: unknown[] }).cycles).toHaveLength(1);
    const bad = await w.t.request(
      'GET',
      `${w.base}/teams/${w.team.id}/cycles?state=old`,
      undefined,
      { cookie },
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'invalid_input' });
  });

  it('read: the cycle with its stats', async () => {
    const w = await running();
    const [c1] = w.cycles;
    const res = await w.t.request('GET', `${w.base}/cycles/${c1?.id}`, undefined, {
      cookie: await w.as('member'),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      cycle: { id: string };
      stats: { cycleId: string; unit: string; days: unknown[] };
    };
    expect(body.cycle.id).toBe(c1?.id);
    expect(body.stats).toMatchObject({ cycleId: c1?.id, unit: 'count' });
    expect(Array.isArray(body.stats.days)).toBe(true);
  });

  it('rename: blank is 400, unknown fields are 400, a name is kept', async () => {
    const w = await running();
    const [c1] = w.cycles;
    const cookie = await w.as('member');
    const path = `${w.base}/cycles/${c1?.id}`;
    for (const body of [{ name: '' }, { name: '   ' }, {}, { name: 'A', extra: 1 }, { name: 3 }]) {
      expect(
        (await w.t.request('PATCH', path, body, { cookie })).status,
        JSON.stringify(body),
      ).toBe(400);
    }
    const ok = await w.t.request('PATCH', path, { name: ' Sprint one ' }, { cookie });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ txid: expect.any(Number) });
    const [row] = await w.db.orm
      .select()
      .from(cycle)
      .where(eq(cycle.id, c1?.id ?? ''));
    expect(row?.name).toBe('Sprint one');
  });

  it('complete: 200 with { txid }, the second time 409 cycle_not_active, a replay with the same key is marked', async () => {
    const w = await running();
    const [c1, c2] = w.cycles;
    const cookie = await w.as('member');
    const first = await w.t.request('POST', `${w.base}/cycles/${c1?.id}/complete`, undefined, {
      cookie,
      headers: { 'idempotency-key': 'complete-1' },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    const txid = ((await first.json()) as { txid: number }).txid;
    const replay = await w.t.request('POST', `${w.base}/cycles/${c1?.id}/complete`, undefined, {
      cookie,
      headers: { 'idempotency-key': 'complete-1' },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.json()).toEqual({ txid });
    const again = await w.t.request('POST', `${w.base}/cycles/${c1?.id}/complete`, undefined, {
      cookie,
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'cycle_not_active' });
    const reused = await w.t.request('POST', `${w.base}/cycles/${c2?.id}/complete`, undefined, {
      cookie,
      headers: { 'idempotency-key': 'complete-1' },
    });
    expect(reused.status).toBe(422);
    const malformed = await w.t.request('POST', `${w.base}/cycles/${c2?.id}/complete`, undefined, {
      cookie,
      headers: { 'idempotency-key': 'has space' },
    });
    expect(malformed.status).toBe(400);
  });

  it('answer 404 for an id that is not a uuid and for a cycle of another workspace', async () => {
    const a = await running();
    const b = await running();
    const cookie = await a.as('owner');
    for (const id of ['nope', b.cycles[0]?.id ?? '']) {
      expect(
        (await a.t.request('GET', `${a.base}/cycles/${id}`, undefined, { cookie })).status,
      ).toBe(404);
      expect(
        (await a.t.request('PATCH', `${a.base}/cycles/${id}`, { name: 'A' }, { cookie })).status,
      ).toBe(404);
      expect(
        (await a.t.request('POST', `${a.base}/cycles/${id}/complete`, undefined, { cookie }))
          .status,
      ).toBe(404);
    }
  });
});
