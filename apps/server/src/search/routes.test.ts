import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { headerActorResolver, TEST_MEMBER_HEADER } from '../test/header-actor-resolver.ts';
import { makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { createSearchRoutes, SEARCHES_PER_MINUTE } from './routes.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[search/routes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

type Who = keyof WorkspaceFixture['members'];
const START = new Date('2026-12-02T10:00:00Z');

describe.skipIf(!databaseUrl)('search route', () => {
  const getDb = useSharedDatabase();

  async function setup(over: { statementTimeoutMs?: number } = {}) {
    const db: Db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await makeIssue(db, f, f.teams.eng.id, 'Zebrafish plan', { description: 'quokka notes' });
    const clock = { at: new Date(START) };
    const app = new Hono().route(
      '/api',
      createSearchRoutes({
        orm: db.orm,
        auth: headerActorResolver(db.orm),
        now: () => new Date(clock.at),
        ...over,
      }),
    );
    const get = (workspaceId: string, memberId: string | null, query: string) =>
      app.request(`/api/w/${workspaceId}/search?${query}`, {
        headers: memberId ? { [TEST_MEMBER_HEADER]: memberId } : {},
      });
    const as = (who: Who, query: string) => get(f.workspaceId, f.members[who].id, query);
    return { db, f, clock, get, as };
  }

  it('answers the hits, never cached', async () => {
    const { as } = await setup();

    const res = await as('member', 'q=zebrafish');

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as { hits: { identifier: string; title: string }[] };
    expect(json.hits.map((hit) => `${hit.identifier} ${hit.title}`)).toEqual([
      'ENG-4 Zebrafish plan',
    ]);
  });

  it('answers 401 without a session, and for a session of another workspace on this URL', async () => {
    const { db, f, get } = await setup();
    const other = await createWorkspaceFixture(db.orm);

    const anonymous = await get(f.workspaceId, null, 'q=zebrafish');
    const foreign = await get(f.workspaceId, other.members.owner.id, 'q=zebrafish');

    expect(anonymous.status).toBe(401);
    expect(foreign.status).toBe(401);
    expect(foreign.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 404 for a malformed workspace id', async () => {
    const { f, get } = await setup();

    expect((await get('not-a-uuid', f.members.owner.id, 'q=zebrafish')).status).toBe(404);
  });

  it('answers the same 404 for a team the person cannot see and for one that does not exist', async () => {
    const { f, as } = await setup();

    const hidden = await as('admin', `q=zebrafish&teamId=${f.teams.ops.id}`);
    const missing = await as('admin', 'q=zebrafish&teamId=99999999-9999-4999-8999-999999999999');

    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());
  });

  it.each([
    ['one character', 'q=a'],
    ['no query', 'limit=5'],
    ['an unknown parameter', 'q=ab&sort=new'],
    ['a team that is not an id', 'q=ab&teamId=nope'],
    ['a limit past 50', 'q=ab&limit=51'],
    ['includeArchived that is not true or false', 'q=ab&includeArchived=1'],
  ])('answers 400 invalid_input for %s', async (_name, query) => {
    const { as } = await setup();

    const res = await as('member', query);

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_input');
  });

  it('refuses a query of 201 characters before anything reaches the database', async () => {
    const { as } = await setup();
    const spy = spyOnPool(getDb().pool);
    try {
      const res = await as('member', `q=${'x'.repeat(201)}`);

      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_input');
      expect(spy.statements.filter((s) => s.text.includes('issue_search_vector'))).toEqual([]);
      expect(spy.statements.filter((s) => s.text.includes('statement_timeout'))).toEqual([]);
    } finally {
      spy.stop();
    }
  });

  it('carries no description, vector or email in a hit that matched in the title', async () => {
    const { as } = await setup();

    const text = await (await as('owner', 'q=zebrafish')).text();
    const [hit] = (JSON.parse(text) as { hits: Record<string, unknown>[] }).hits;

    expect(Object.keys(hit ?? {})).not.toContain('description');
    expect(text).not.toContain('quokka');
    expect(text).not.toContain('example.test');
    expect(text).not.toContain('vector');
  });

  describe('rate limit', () => {
    it('lets 120 searches in a minute through and refuses the 121st with Retry-After', async () => {
      const { as } = await setup();
      expect(SEARCHES_PER_MINUTE).toBe(120);

      for (let n = 0; n < SEARCHES_PER_MINUTE; n++) {
        const ok = await as('member', 'q=zebrafish');
        expect(ok.status, `request ${n + 1}`).toBe(200);
      }
      const refused = await as('member', 'q=zebrafish');

      expect(refused.status).toBe(429);
      expect(((await refused.json()) as { error: string }).error).toBe('rate_limited');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(refused.headers.get('cache-control')).toBe('no-store');
    });

    it('counts per member, and starts again when the minute is over', async () => {
      const { as, clock } = await setup();
      for (let n = 0; n < SEARCHES_PER_MINUTE; n++) await as('member', 'q=zebrafish');
      expect((await as('member', 'q=zebrafish')).status).toBe(429);

      expect((await as('owner', 'q=zebrafish')).status).toBe(200);
      clock.at = new Date(START.getTime() + 61_000);
      expect((await as('member', 'q=zebrafish')).status).toBe(200);
    });

    it('runs no statement for a refused request', async () => {
      const { as } = await setup();
      for (let n = 0; n < SEARCHES_PER_MINUTE; n++) await as('member', 'q=zebrafish');
      const spy = spyOnPool(getDb().pool);
      try {
        const refused = await as('member', 'q=zebrafish');

        expect(refused.status).toBe(429);
        expect(spy.statements.filter((s) => s.text.includes('issue_search_vector'))).toEqual([]);
      } finally {
        spy.stop();
      }
    });
  });

  describe('time limit', () => {
    it('starts the transaction by setting the statement timeout to 2000 ms', async () => {
      const { as } = await setup();
      const spy = spyOnPool(getDb().pool);
      try {
        const res = await as('member', 'q=zebrafish');
        expect(res.status).toBe(200);

        const texts = spy.statements.map((s) => s.text.toLowerCase());
        const begin = texts.findIndex((text) => text.startsWith('begin'));
        const first = spy.statements[begin + 1];
        expect(begin).toBeGreaterThanOrEqual(0);
        expect(texts[begin]).toContain('read only');
        expect(first?.text).toContain("set_config('statement_timeout'");
        expect(first?.values).toContain('2000');
      } finally {
        spy.stop();
      }
    });

    it('answers 503 search_timeout for a statement the database cancels, with no query text anywhere, and serves the next request', async () => {
      const { as } = await setup({ statementTimeoutMs: 30 });
      const secret = 'canarytext';
      const logs = (['error', 'warn', 'info', 'log'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => {}),
      );
      const spy = spyOnPool(getDb().pool, {
        // A real cancellation: the connection sleeps past the transaction's own statement timeout.
        before: async (text, run) => {
          if (text.includes('with candidates as')) await run('select pg_sleep(1)');
        },
      });
      try {
        const res = await as('member', `q=${secret}`);
        const body = await res.text();

        expect(res.status).toBe(503);
        expect(JSON.parse(body).error).toBe('search_timeout');
        expect(body).not.toContain(secret);
        expect(body).not.toContain('select');
        for (const log of logs) {
          expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
        }
      } finally {
        spy.stop();
        for (const log of logs) log.mockRestore();
      }

      const again = await as('member', 'q=zebrafish');
      expect(again.status).toBe(200);
    });
  });
});
