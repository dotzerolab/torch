import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateToken } from '../auth/tokens.ts';
import type { Orm } from '../db.ts';
import { ISSUE_BODY_LIMIT } from '../issues/routes.ts';
import { deactivateServiceAccount, revokeServiceToken } from '../service-accounts/service.ts';
import { successOf } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Routes } from './routes.ts';
import { generateServiceToken } from './token-format.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[v1/routes.test] SKIPPED the /api/v1 tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const unique = () => crypto.randomUUID().slice(0, 8);
const HOUR = 60 * 60 * 1000;

afterEach(() => {
  vi.restoreAllMocks();
});

describe.skipIf(!databaseUrl)('/api/v1 behind bearer authentication', () => {
  const getDb = useSharedDatabase();

  async function setup(opts: { rateLimitPerMinute?: number; ownerEmail?: string } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(
      db.orm,
      opts.ownerEmail ? { email: { owner: opts.ownerEmail } } : {},
    );
    const made = await makeServiceToken(db, f, {
      teamIds: [f.teams.eng.id, f.teams.ops.id],
      rateLimitPerMinute: opts.rateLimitPerMinute,
    });
    const t = createAuthTestApp(db);
    const call = (
      method: string,
      path: string,
      o: {
        secret?: string;
        headers?: Record<string, string>;
        body?: unknown;
        cookie?: string;
        origin?: string | null;
      } = {},
    ) =>
      t.request(method, path, o.body, {
        origin: o.origin === undefined ? null : o.origin,
        cookie: o.cookie,
        headers: {
          ...(o.secret ? { authorization: `Bearer ${o.secret}` } : {}),
          ...o.headers,
        },
      });
    return { db, f, t, call, ...made };
  }

  it('GET /api/v1/me answers the account, its teams and the token, never the hash or the secret', async () => {
    const { f, call, secret, accountId, tokenId } = await setup();

    const res = await call('GET', '/api/v1/me', { secret });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      account: { id: string; name: string; handle: string };
      workspaceId: string;
      teams: Array<{ id: string; key: string; name: string; private: boolean }>;
      token: { id: string; name: string; rateLimitPerMinute: number };
    };
    expect(Object.keys(body).sort()).toEqual(['account', 'teams', 'token', 'workspaceId']);
    expect(body.account).toEqual({
      id: accountId,
      name: 'Test integrator',
      handle: expect.stringMatching(/^svc-[0-9a-f]{8}$/),
    });
    expect(body.workspaceId).toBe(f.workspaceId);
    expect(body.teams).toEqual([
      { id: f.teams.eng.id, key: 'ENG', name: f.teams.eng.name, private: false },
      { id: f.teams.ops.id, key: 'OPS', name: 'Operations', private: true },
    ]);
    expect(body.token).toEqual({ id: tokenId, name: 'Test token', rateLimitPerMinute: 300 });
    const text = JSON.stringify(body);
    expect(text).not.toContain(secret);
    expect(text.toLowerCase()).not.toContain('hash');
    expect(text).not.toContain('@');
  });

  it('a POST with a valid token and no Origin header is answered by the v1 envelope (404), not by the CSRF guard', async () => {
    const { call, secret } = await setup();

    const res = await call('POST', '/api/v1/me', { secret, body: {} });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found', message: 'Not found.' });
  });

  it('a cookie-only request is 401, and so is a session cookie with no bearer', async () => {
    const ownerEmail = `owner-${unique()}@example.test`;
    const { call, t } = await setup({ ownerEmail });
    const { cookie } = await t.signIn(ownerEmail);

    for (const method of ['GET', 'POST']) {
      const res = await call(method, '/api/v1/me', {
        cookie,
        body: method === 'POST' ? {} : undefined,
      });
      expect(res.status, method).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
    }
    expect((await call('GET', '/api/v1/me', { cookie })).status).toBe(401);
  });

  it('no header, Basic, a cookie only, a session token, a malformed, an unknown, a revoked and a deactivated token all answer the same 401', async () => {
    const { db, f, call, secret, owner } = await setup();
    const revoked = await makeServiceToken(db, f);
    successOf(await revokeServiceToken(db.orm, owner, revoked.accountId, revoked.tokenId));
    const deactivated = await makeServiceToken(db, f);
    successOf(await deactivateServiceAccount(db.orm, owner, deactivated.accountId));
    expect((await call('GET', '/api/v1/me', { secret })).status).toBe(200);

    const attempts: Array<[string, Record<string, string>]> = [
      ['no header', {}],
      ['Basic', { authorization: `Basic ${Buffer.from(`user:${secret}`).toString('base64')}` }],
      ['a cookie only', { cookie: `sid=${secret}` }],
      ['a session token', { authorization: `Bearer ${generateToken()}` }],
      ['a malformed token', { authorization: `Bearer ${secret.slice(5)}` }],
      ['an unknown token', { authorization: `Bearer ${generateServiceToken().secret}` }],
      ['a revoked token', { authorization: `Bearer ${revoked.secret}` }],
      ['a deactivated account', { authorization: `Bearer ${deactivated.secret}` }],
    ];
    const answers = [];
    for (const [name, headers] of attempts) {
      const res = await call('GET', '/api/v1/me', { headers });
      expect(res.status, name).toBe(401);
      expect(res.headers.get('www-authenticate'), name).toBe('Bearer');
      expect(res.headers.get('cache-control'), name).toBe('no-store');
      answers.push(await res.text());
    }
    expect(new Set(answers).size).toBe(1);
    expect(JSON.parse(answers[0] ?? '')).toEqual({
      error: 'unauthenticated',
      message: 'Sign in to continue.',
    });
    // The 401 carries nothing of what was sent.
    for (const text of answers) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(revoked.secret);
    }
  });

  it('the session cookie is not refreshed on /api/v1', async () => {
    const ownerEmail = `owner-${unique()}@example.test`;
    const { f, call, t, secret } = await setup({ ownerEmail });
    const { cookie } = await t.signIn(ownerEmail);
    t.clock.current = new Date(t.clock.current.getTime() + HOUR + 60_000);

    // The control: a cookie route slides the session and sends the cookie again.
    const control = await call('GET', `/api/w/${f.workspaceId}/members`, { cookie });
    expect(control.status).toBe(200);
    expect(control.headers.getSetCookie()).toHaveLength(1);

    // A day later the cookie is stale again, and a v1 request that carries it (with a valid token) sends no cookie.
    t.clock.current = new Date(t.clock.current.getTime() + HOUR + 60_000);
    for (const secretToSend of [secret, undefined]) {
      const res = await call('GET', '/api/v1/me', { cookie, secret: secretToSend });
      expect(res.headers.getSetCookie(), String(secretToSend)).toEqual([]);
    }
  });

  it('an unknown /api/v1 path and an unsupported method answer the envelope with 404', async () => {
    const { call, secret } = await setup();

    for (const [method, path] of [
      ['GET', '/api/v1'],
      ['GET', '/api/v1/'],
      ['GET', '/api/v1/nope'],
      ['GET', '/api/v1/me/extra'],
      ['POST', '/api/v1/me'],
      ['PUT', '/api/v1/me'],
      ['PATCH', '/api/v1/me'],
      ['DELETE', '/api/v1/me'],
    ] as const) {
      const res = await call(method, path, { secret, body: method === 'GET' ? undefined : {} });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.json(), `${method} ${path}`).toEqual({
        error: 'not_found',
        message: 'Not found.',
      });
    }
    // Without a token the answer is 401 whatever the path: nothing tells an anonymous caller which routes exist.
    expect((await call('GET', '/api/v1/nope')).status).toBe(401);
  });

  it('a body over the limit is 413 in the envelope: 16 KiB, except 512 KiB for the issue routes', async () => {
    const { call, secret } = await setup();
    const sized = (bytes: number) => JSON.stringify({ text: 'x'.repeat(bytes) });

    const small = await call('POST', '/api/v1/me', { secret, body: sized(16 * 1024 + 1) });
    const aboveIssue = await call('POST', '/api/v1/issues', {
      secret,
      body: sized(ISSUE_BODY_LIMIT + 1),
    });
    const patchAbove = await call('PATCH', '/api/v1/issues/abc', {
      secret,
      body: sized(ISSUE_BODY_LIMIT + 1),
    });
    const issueSized = await call('POST', '/api/v1/issues', { secret, body: sized(20 * 1024) });
    const patchSized = await call('PATCH', '/api/v1/issues/abc', {
      secret,
      body: sized(20 * 1024),
    });

    for (const res of [small, aboveIssue, patchAbove]) {
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({
        error: 'invalid_input',
        message: 'The request body is too large.',
      });
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    // 20 KiB is inside the issue limit: it reaches the route, which refuses on its own terms (no Idempotency-Key).
    for (const res of [issueSized, patchSized]) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('idempotency_key_required');
    }
  });

  it('the body limit sits behind the token: an anonymous large body is 401, not buffered', async () => {
    const { call } = await setup();

    const res = await call('POST', '/api/v1/issues', {
      body: JSON.stringify({ text: 'x'.repeat(ISSUE_BODY_LIMIT + 1) }),
    });

    expect(res.status).toBe(401);
  });

  it('every answer from /api/v1 carries Cache-Control: no-store', async () => {
    const { call, secret } = await setup({ rateLimitPerMinute: 2 });

    const answers = [
      await call('GET', '/api/v1/me', { secret }),
      await call('GET', '/api/v1/me', { secret }),
      await call('GET', '/api/v1/me', { secret }), // 429
      await call('GET', '/api/v1/me'), // 401
    ];

    expect(answers.map((res) => res.status)).toEqual([200, 200, 429, 401]);
    for (const res of answers) expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('the 301st request answers 429 with Retry-After and the envelope, and the limit is per token', async () => {
    const { db, f, call, secret } = await setup({ rateLimitPerMinute: 3 });
    const other = await makeServiceToken(db, f, { rateLimitPerMinute: 3 });

    const answers = [];
    for (let n = 0; n < 4; n++) answers.push(await call('GET', '/api/v1/me', { secret }));

    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 429]);
    expect(Number(answers[3]?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const body = (await answers[3]?.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['error', 'message']);
    expect(body.error).toBe('rate_limited');
    expect(JSON.stringify(body)).not.toContain(secret);
    expect((await call('GET', '/api/v1/me', { secret: other.secret })).status).toBe(200);
  });

  it('an unexpected error answers 500 { error: internal } and logs no secret', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { secret } = await setup();
    const broken = new Proxy({} as Orm, {
      get() {
        throw new Error(`boom with ${secret}`);
      },
    });
    const app = createV1Routes({ orm: broken });

    const res = await app.fetch(
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${secret}` } }),
    );

    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe('internal');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(log.mock.calls)).not.toContain('boom');
  });
});
