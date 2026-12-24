// The exit gates of the integrator API, over HTTP, through the real app (`createApp` with the real token resolver):
//   1. the feed under concurrent writers: no event missed, none twice, in commit order;
//   2. 429 and Retry-After: the limit of one token, its header and its next window;
//   3. idempotency and external references under concurrency;
//   4. the permission matrix: every row of V1_ENDPOINTS for every kind of caller;
//   5. the OpenAPI document and the routes agree.
// Each prints what it proved (`console.info`), so a run of this file is also the evidence for the pull request.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { event, issue, team } from '@torch/shared/db/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import { createComment } from '../comments/service.ts';
import { decodeEventCursor } from '../events/read.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createRouteProbeApp } from '../test/endpoints.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Callers } from '../test/v1-callers.ts';
import { V1_ENDPOINTS, type V1CallerKind } from './endpoints.ts';
import { V1_EVENT_TYPES } from './feed.ts';
import { buildOpenApi } from './openapi.ts';
import { honoPath, V1_OPERATIONS } from './registry.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[v1/exit-gates.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const proved = (gate: string, text: string) => console.info(`[exit gate: ${gate}] ${text}`);

describe.skipIf(!databaseUrl)('the exit gates of the integrator API', () => {
  const getDb = useSharedDatabase();

  // 350 requests and a poller on a real database: two seconds alone, more than the default five on a busy machine.
  describe('the feed under concurrent writers', { timeout: 60_000 }, () => {
    const ROUNDS = 5;

    it(`20 creates, 20 updates, 5 comments and 5 refused writes at once, with one poller: no event missed or repeated, in commit order (${ROUNDS} rounds)`, async () => {
      const db = getDb();
      const t = createAuthTestApp(db);
      let totalEvents = 0;

      for (let round = 1; round <= ROUNDS; round++) {
        const f = await createWorkspaceFixture(db.orm);
        const made = await makeServiceToken(db, f, { rateLimitPerMinute: 6000 });
        const bearer = { authorization: `Bearer ${made.secret}` };
        const call = (method: string, path: string, body?: unknown, key?: string) =>
          t.request(method, path, body, {
            origin: null,
            headers: { ...bearer, ...(key ? { 'idempotency-key': key } : {}) },
          });
        const owner = await actorOf(db, f, 'owner');
        const teamId = f.teams.eng.id;

        // Twenty issues the account made, to update while others are created.
        const own: string[] = [];
        for (let index = 0; index < 20; index++) {
          const res = await call(
            'POST',
            '/api/v1/issues',
            { teamId, title: `Own ${index}` },
            `own-${round}-${index}`,
          );
          expect(res.status).toBe(201);
          own.push(((await res.json()) as { issue: { id: string } }).issue.id);
        }
        const person = f.issues.eng[0];
        if (!person) throw new Error('no fixture issue');

        // The poller: walks the feed by nextCursor with a little jitter, until the writers are done and nothing is left.
        const polled: Array<{ id: string; cursor: string }> = [];
        let writing = true;
        const poller = (async () => {
          let after: string | undefined;
          for (;;) {
            const res = await t.request(
              'GET',
              `/api/v1/events${after ? `?after=${after}` : ''}`,
              undefined,
              { origin: null, headers: bearer },
            );
            expect(res.status).toBe(200);
            const page = (await res.json()) as {
              events: Array<{ id: string; cursor: string }>;
              nextCursor: string;
              hasMore: boolean;
            };
            polled.push(...page.events);
            after = page.nextCursor;
            if (!writing && !page.hasMore && page.events.length === 0) return;
            await sleep(Math.floor(Math.random() * 3));
          }
        })();

        const refused = (index: number) =>
          // A write that gets as far as taking a number and is then refused: it rolls back whole.
          call(
            'POST',
            '/api/v1/issues',
            { teamId, title: `Refused ${index}`, assigneeId: crypto.randomUUID() },
            `refused-${round}-${index}`,
          );
        const results = await Promise.all([
          ...Array.from({ length: 20 }, (_, index) =>
            call(
              'POST',
              '/api/v1/issues',
              { teamId, title: `New ${index}` },
              `new-${round}-${index}`,
            ),
          ),
          ...own.map((id, index) =>
            call(
              'PATCH',
              `/api/v1/issues/${id}`,
              { title: `Renamed ${index}` },
              `rename-${round}-${index}`,
            ),
          ),
          ...Array.from({ length: 5 }, (_, index) =>
            createComment(db.orm, owner, person.id, { body: `Comment ${index}` }),
          ),
          ...Array.from({ length: 5 }, (_, index) => refused(index)),
        ]);
        writing = false;
        await poller;

        const statusesOf = (from: number, to: number) =>
          results.slice(from, to).map((res) => (res as Response).status);
        expect(statusesOf(0, 20)).toEqual(Array(20).fill(201));
        expect(statusesOf(20, 40)).toEqual(Array(20).fill(200));
        expect(results.slice(40, 45).every((res) => (res as { ok: boolean }).ok)).toBe(true);
        expect(statusesOf(45, 50)).toEqual(Array(5).fill(422));

        // What is committed, in commit order, as the database says.
        const committed = await db.orm
          .select({ id: event.id, seq: event.seq, type: event.type })
          .from(event)
          .where(
            and(eq(event.workspaceId, f.workspaceId), inArray(event.type, [...V1_EVENT_TYPES])),
          )
          .orderBy(asc(event.seq));
        expect(committed.every((row) => row.seq !== null)).toBe(true);
        const ids = polled.map((entry) => entry.id);
        expect(new Set(ids).size, 'an event came twice').toBe(ids.length);
        expect(new Set(ids), 'the polled set is the committed set').toEqual(
          new Set(committed.map((row) => row.id)),
        );
        expect(ids, 'the polled order is the commit order').toEqual(committed.map((row) => row.id));
        const numbers = polled.map((entry) => decodeEventCursor(entry.cursor) ?? -1);
        expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
        expect(
          numbers.every((value, index) => index === 0 || value > (numbers[index - 1] ?? 0)),
        ).toBe(true);
        // 20 setup creates + 20 creates + 20 updates (a title change is one issue.updated); comments and refusals add none.
        expect(committed).toHaveLength(60);
        totalEvents += committed.length;
      }
      proved(
        'feed under concurrent writers',
        `${ROUNDS} rounds of 50 concurrent writes and a poller: ${totalEvents} events, each seen once, in commit order, none missed; refused writes left no event`,
      );
    });
  });

  describe('429 and Retry-After', () => {
    it('the 4th call of a token with limit 3 is 429 with a Retry-After that matches the time left, and the next window passes', async () => {
      const db = getDb();
      const t = createAuthTestApp(db);
      const f = await createWorkspaceFixture(db.orm);
      const made = await makeServiceToken(db, f, { rateLimitPerMinute: 3 });
      const other = await makeServiceToken(db, f, { rateLimitPerMinute: 3 });
      const get = (secret: string) =>
        t.request('GET', '/api/v1/me', undefined, {
          origin: null,
          headers: { authorization: `Bearer ${secret}` },
        });
      const start = t.clock.current.getTime();

      const first = await get(made.secret);
      t.clock.current = new Date(start + 10_000);
      const second = await get(made.secret);
      t.clock.current = new Date(start + 20_000);
      const third = await get(made.secret);
      t.clock.current = new Date(start + 30_000);
      const fourth = await get(made.secret);
      const retry = fourth.headers.get('retry-after');
      const otherToken = await get(other.secret);
      // Just before the first hit leaves the window it is still refused; after it, one call passes again.
      t.clock.current = new Date(start + 59_999);
      const stillRefused = await get(made.secret);
      t.clock.current = new Date(start + 60_001);
      const passes = await get(made.secret);

      expect([first.status, second.status, third.status]).toEqual([200, 200, 200]);
      expect(fourth.status).toBe(429);
      expect(retry).toMatch(/^[1-9]\d*$/);
      expect(Number(retry)).toBe(30);
      expect(await fourth.json()).toEqual({
        error: 'rate_limited',
        message: 'Too many requests. Try again in a moment.',
      });
      expect(fourth.headers.get('cache-control')).toBe('no-store');
      expect(otherToken.status, 'the limit is per token').toBe(200);
      expect(stillRefused.status).toBe(429);
      expect(Number(stillRefused.headers.get('retry-after'))).toBe(1);
      expect(passes.status).toBe(200);
      proved(
        '429 and Retry-After',
        `limit 3: calls 1-3 passed, the 4th was 429 with Retry-After ${retry} (30 s left of the window), another token was untouched, the call after the window passed`,
      );
    });
  });

  describe('idempotency and external references under concurrency', () => {
    it('10 creates with the same key and body make one issue and nine replays', async () => {
      const db = getDb();
      const t = createAuthTestApp(db);
      const f = await createWorkspaceFixture(db.orm);
      const made = await makeServiceToken(db, f, { rateLimitPerMinute: 6000 });
      const body = { teamId: f.teams.eng.id, title: 'Raced with itself' };
      const [before] = await db.orm
        .select({ counter: team.issueCounter })
        .from(team)
        .where(eq(team.id, f.teams.eng.id));

      const answers = await Promise.all(
        Array.from({ length: 10 }, () =>
          t.request('POST', '/api/v1/issues', body, {
            origin: null,
            headers: { authorization: `Bearer ${made.secret}`, 'idempotency-key': 'one-key' },
          }),
        ),
      );

      const json = await Promise.all(
        answers.map(async (res) => (await res.json()) as { issue: { id: string } }),
      );
      expect(answers.map((res) => res.status)).toEqual(Array(10).fill(201));
      expect(new Set(json.map((entry) => entry.issue.id)).size).toBe(1);
      const replays = answers.filter((res) => res.headers.get('idempotent-replayed') === 'true');
      expect(replays).toHaveLength(9);
      const rows = await db.orm
        .select()
        .from(issue)
        .where(and(eq(issue.workspaceId, f.workspaceId), eq(issue.title, 'Raced with itself')));
      expect(rows).toHaveLength(1);
      const [after] = await db.orm
        .select({ counter: team.issueCounter })
        .from(team)
        .where(eq(team.id, f.teams.eng.id));
      expect((after?.counter ?? 0) - (before?.counter ?? 0), 'one number used').toBe(1);
      proved(
        'idempotency',
        '10 concurrent creates with one key: 1 issue, 9 replays marked Idempotent-Replayed, 1 number used',
      );
    });

    it('10 updates with the same key make one change and nine replays', async () => {
      const db = getDb();
      const t = createAuthTestApp(db);
      const f = await createWorkspaceFixture(db.orm);
      const made = await makeServiceToken(db, f, { rateLimitPerMinute: 6000 });
      const headers = { authorization: `Bearer ${made.secret}` };
      const created = await t.request(
        'POST',
        '/api/v1/issues',
        { teamId: f.teams.eng.id, title: 'To be renamed' },
        { origin: null, headers: { ...headers, 'idempotency-key': 'create' } },
      );
      const id = ((await created.json()) as { issue: { id: string } }).issue.id;

      const answers = await Promise.all(
        Array.from({ length: 10 }, () =>
          t.request(
            'PATCH',
            `/api/v1/issues/${id}`,
            { title: 'Renamed once' },
            { origin: null, headers: { ...headers, 'idempotency-key': 'rename' } },
          ),
        ),
      );

      expect(answers.map((res) => res.status)).toEqual(Array(10).fill(200));
      expect(
        answers.filter((res) => res.headers.get('idempotent-replayed') === 'true'),
      ).toHaveLength(9);
      const updates = await db.orm
        .select()
        .from(event)
        .where(and(eq(event.subjectId, id), eq(event.type, 'issue.updated')));
      expect(updates).toHaveLength(1);
      proved('idempotency', '10 concurrent updates with one key: 1 change, 9 replays');
    });

    it('10 creates with different keys and the same external reference make one issue and nine 409', async () => {
      const db = getDb();
      const t = createAuthTestApp(db);
      const f = await createWorkspaceFixture(db.orm);
      const made = await makeServiceToken(db, f, { rateLimitPerMinute: 6000 });
      const externalRef = { source: 'crm', id: 'raced-1' };

      const answers = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          t.request(
            'POST',
            '/api/v1/issues',
            { teamId: f.teams.eng.id, title: 'Raced for the reference', externalRef },
            {
              origin: null,
              headers: {
                authorization: `Bearer ${made.secret}`,
                'idempotency-key': `key-${index}`,
              },
            },
          ),
        ),
      );

      const created = answers.filter((res) => res.status === 201);
      const refused = answers.filter((res) => res.status === 409);
      expect(created).toHaveLength(1);
      expect(refused).toHaveLength(9);
      const [first] = created;
      if (!first) throw new Error('no create succeeded');
      const winner = ((await first.json()) as { issue: { id: string; identifier: string } }).issue;
      for (const res of refused) {
        const body = (await res.json()) as {
          error: string;
          details?: { issueId: string; identifier: string };
        };
        expect(body.error).toBe('external_ref_exists');
        expect(body.details).toEqual({ issueId: winner.id, identifier: winner.identifier });
      }
      const rows = await db.orm
        .select()
        .from(issue)
        .where(
          and(eq(issue.workspaceId, f.workspaceId), eq(issue.title, 'Raced for the reference')),
        );
      expect(rows).toHaveLength(1);
      proved(
        'external reference',
        '10 concurrent creates with 10 keys and one reference: 1 issue, 9 × 409 external_ref_exists naming it',
      );
    });
  });

  describe('the permission matrix for tokens', () => {
    it('every row of V1_ENDPOINTS answers every kind of caller as the table says', async () => {
      const { t, headers, ids } = await createV1Callers(getDb());
      let checked = 0;

      for (const c of V1_ENDPOINTS) {
        const sent = c.request?.(ids) ?? { path: c.path };
        for (const [kind, status] of Object.entries(c.expect) as Array<[V1CallerKind, number]>) {
          const { cookie, ...rest } = headers[kind];
          const res = await t.request(c.method, sent.path, sent.body, {
            origin: null,
            cookie,
            headers: { ...rest, ...sent.headers },
          });
          expect(res.status, `${kind} on ${c.name}`).toBe(status);
          expect(res.headers.get('cache-control'), `${kind} on ${c.name}`).toBe('no-store');
          checked++;
        }
      }
      expect(checked).toBe(V1_ENDPOINTS.length * 8);
      proved(
        'permission matrix',
        `${V1_ENDPOINTS.length} endpoint rows × 8 kinds of caller = ${checked} answers, all as the table says`,
      );
    });
  });

  describe('OpenAPI', () => {
    it('the committed document is the registry’s, and the registry is the app’s routes', () => {
      const committed = readFileSync(
        fileURLToPath(new URL('../../../../docs/api/openapi.json', import.meta.url)),
        'utf8',
      );
      const registered = listRoutes(createRouteProbeApp())
        .filter((route) => route.path.startsWith('/api/v1/'))
        .map((route) => `${route.method} ${route.path}`)
        .sort();
      const declared = V1_OPERATIONS.map(
        (op) => `${op.method.toUpperCase()} /api/v1${honoPath(op.path)}`,
      ).sort();

      expect(committed).toBe(`${JSON.stringify(buildOpenApi(V1_OPERATIONS), null, 2)}\n`);
      expect(registered).toEqual(declared);
      proved(
        'OpenAPI',
        `docs/api/openapi.json equals the registry; ${declared.length} operations = ${registered.length} routes`,
      );
    });
  });
});
