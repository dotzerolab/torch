// One error shape on every route: whatever refuses a request on /api/v1 (no such path, a method the path does not take,
// a body that is not JSON, one that is too large, a bad query, a handler that throws) answers the same
// `{ error, message, details? }` with no-store, and never a stack, a statement or a token.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Orm } from '../db.ts';
import { ISSUE_BODY_LIMIT } from '../issues/routes.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { envelopeSchema } from '../test/v1-harness.ts';
import { createV1Routes } from './routes.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[v1/envelope-routes.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

afterEach(() => {
  vi.restoreAllMocks();
});

const SOME_ID = '00000000-0000-4000-8000-000000000000';
const BIG = JSON.stringify({ text: 'x'.repeat(ISSUE_BODY_LIMIT + 1) });

describe.skipIf(!databaseUrl)('every refusal on /api/v1 is the envelope', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f);
    const t = createAuthTestApp(db);
    const call = (
      method: string,
      path: string,
      body?: string,
      headers: Record<string, string> = {},
    ) =>
      t.request(method, path, body, {
        origin: null,
        headers: { authorization: `Bearer ${made.secret}`, ...headers },
      });
    return { db, f, call, ...made };
  }

  const table: Array<{
    name: string;
    method: string;
    path: string;
    body?: string;
    key?: boolean;
    status: number;
    code: string;
  }> = [
    {
      name: 'an unknown path',
      method: 'GET',
      path: '/api/v1/nope',
      status: 404,
      code: 'not_found',
    },
    { name: 'the base path', method: 'GET', path: '/api/v1', status: 404, code: 'not_found' },
    {
      name: 'a path with a trailing part',
      method: 'GET',
      path: '/api/v1/me/extra',
      status: 404,
      code: 'not_found',
    },
    {
      name: 'a method the path does not take',
      method: 'DELETE',
      path: `/api/v1/issues/${SOME_ID}`,
      status: 404,
      code: 'not_found',
    },
    {
      name: 'a write on a read-only path',
      method: 'POST',
      path: '/api/v1/me',
      body: '{}',
      status: 404,
      code: 'not_found',
    },
    {
      name: 'PUT on a collection',
      method: 'PUT',
      path: '/api/v1/issues',
      body: '{}',
      status: 404,
      code: 'not_found',
    },
    { name: 'OPTIONS', method: 'OPTIONS', path: '/api/v1/issues', status: 404, code: 'not_found' },
    {
      name: 'malformed JSON',
      method: 'POST',
      path: '/api/v1/issues',
      body: '{"title":',
      key: true,
      status: 400,
      code: 'invalid_input',
    },
    {
      name: 'a body that is not JSON',
      method: 'PATCH',
      path: `/api/v1/issues/${SOME_ID}`,
      body: 'title=x',
      key: true,
      status: 400,
      code: 'invalid_input',
    },
    {
      name: 'a body over the limit (create)',
      method: 'POST',
      path: '/api/v1/issues',
      body: BIG,
      key: true,
      status: 413,
      code: 'invalid_input',
    },
    {
      name: 'a body over the limit (update)',
      method: 'PATCH',
      path: `/api/v1/issues/${SOME_ID}`,
      body: BIG,
      key: true,
      status: 413,
      code: 'invalid_input',
    },
    {
      name: 'a bad query',
      method: 'GET',
      path: '/api/v1/issues?limit=abc',
      status: 400,
      code: 'invalid_input',
    },
    {
      name: 'an unknown query parameter on a path with none',
      method: 'GET',
      path: '/api/v1/me?x=1',
      status: 400,
      code: 'invalid_input',
    },
    {
      name: 'an id that is not one',
      method: 'GET',
      path: '/api/v1/issues/%20',
      status: 404,
      code: 'not_found',
    },
  ];

  for (const row of table) {
    it(`${row.name}: ${row.status} ${row.code}, in the envelope`, async () => {
      const { call } = await setup();

      const res = await call(
        row.method,
        row.path,
        row.body,
        row.key ? { 'idempotency-key': 'k' } : {},
      );

      expect(res.status).toBe(row.status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-type')).toContain('application/json');
      const body = await res.json();
      expect(envelopeSchema.safeParse(body).success, JSON.stringify(body)).toBe(true);
      expect((body as { error: string }).error).toBe(row.code);
    });
  }

  it('a handler that throws answers 500 { error: internal }, logs the name only, and leaks neither token nor statement', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, secret, f } = await setup();
    const issue = f.issues.eng[0];
    if (!issue) throw new Error('no fixture issue');
    // Authentication reads through `select`; the handler's own work goes through `transaction`, which breaks here.
    const orm = new Proxy(db.orm, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          throw Object.assign(new Error(`select * from issue where id = '${issue.id}' ${secret}`), {
            code: '57014',
          });
        }
        return Reflect.get(target, property, receiver);
      },
    }) as Orm;
    const app = createV1Routes({ orm });

    const res = await app.fetch(
      new Request(`http://localhost/issues/${issue.id}`, {
        headers: { authorization: `Bearer ${secret}` },
      }),
    );

    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(envelopeSchema.safeParse(body).success).toBe(true);
    expect((body as { error: string }).error).toBe('internal');
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('57014');
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('select *');
    expect(JSON.stringify(body)).not.toContain(secret);
  });
});
