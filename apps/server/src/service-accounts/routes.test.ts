import { describe, expect, it } from 'vitest';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { isWellFormedServiceToken } from '../v1/token-format.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[service-accounts/routes.test] SKIPPED the service account route tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const ROLES = ['owner', 'admin', 'member', 'guest'] as const;

describe.skipIf(!databaseUrl)('service account admin routes', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f);
    const t = createAuthTestApp(db);
    const cookies = {} as Record<(typeof ROLES)[number], string>;
    for (const role of ROLES) {
      cookies[role] = (await openSession(db.orm, f.workspaceId, f.members[role].id)).cookie;
    }
    const base = `/api/w/${f.workspaceId}/service-accounts`;
    const call = (
      method: string,
      path: string,
      o: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
    ) => t.request(method, path, o.body, { cookie: o.cookie, headers: o.headers });
    return { db, f, t, cookies, base, call, ...made };
  }

  /** The six routes with a valid body for the workspace of `f`. */
  const routes = (
    f: WorkspaceFixture,
    base: string,
    account: string,
    token: string,
  ): Array<{ name: string; method: string; path: string; body?: unknown }> => [
    { name: 'list', method: 'GET', path: base },
    { name: 'create', method: 'POST', path: base, body: { name: 'x', teamIds: [f.teams.eng.id] } },
    { name: 'teams', method: 'PUT', path: `${base}/${account}/teams`, body: { teamIds: [] } },
    { name: 'token', method: 'POST', path: `${base}/${account}/tokens`, body: { name: 'x' } },
    { name: 'revoke', method: 'DELETE', path: `${base}/${account}/tokens/${token}` },
    { name: 'deactivate', method: 'POST', path: `${base}/${account}/deactivate` },
  ];

  it('owner and admin succeed on every route, member and guest are 403, no cookie is 401, another workspace is 404', async () => {
    const s = await setup();
    const other = await createWorkspaceFixture(s.db.orm);
    const otherCookie = (await openSession(s.db.orm, other.workspaceId, other.members.owner.id))
      .cookie;
    const statusOf = (route: ReturnType<typeof routes>[number], cookie?: string) =>
      s.call(route.method, route.path, { cookie, body: route.body }).then((res) => res.status);

    for (const role of ['member', 'guest'] as const) {
      for (const route of routes(s.f, s.base, s.accountId, s.tokenId)) {
        expect(await statusOf(route, s.cookies[role]), `${role} ${route.name}`).toBe(403);
      }
    }
    for (const route of routes(s.f, s.base, s.accountId, s.tokenId)) {
      expect(await statusOf(route), `no cookie ${route.name}`).toBe(401);
      // A session of another workspace on this workspace's URL.
      expect(await statusOf(route, otherCookie), `other session ${route.name}`).toBe(401);
    }
    // Every state-changing route keeps working for the allowed roles: a fresh account per role.
    for (const role of ['admin', 'owner'] as const) {
      const fresh = await makeServiceToken(s.db, s.f);
      const expected = [200, 201, 200, 201, 200, 200];
      const answers = [];
      for (const route of routes(s.f, s.base, fresh.accountId, fresh.tokenId)) {
        answers.push(await statusOf(route, s.cookies[role]));
      }
      expect(answers, role).toEqual(expected);
    }
  });

  it('an account or a token of another workspace is 404, whatever the role', async () => {
    const s = await setup();
    const other = await createWorkspaceFixture(s.db.orm);
    const foreign = await makeServiceToken(s.db, other);

    for (const route of routes(s.f, s.base, foreign.accountId, foreign.tokenId).slice(2)) {
      for (const role of ['owner', 'admin'] as const) {
        const res = await s.call(route.method, route.path, {
          cookie: s.cookies[role],
          body: route.body,
        });
        expect(res.status, `${role} ${route.name}`).toBe(404);
        expect(await res.json()).toEqual({ error: 'not_found', message: 'Not found.' });
      }
    }
    // A token of this workspace's account is not reachable through another account.
    const second = await makeServiceToken(s.db, s.f);
    const crossed = await s.call('DELETE', `${s.base}/${second.accountId}/tokens/${s.tokenId}`, {
      cookie: s.cookies.owner,
    });
    expect(crossed.status).toBe(404);
  });

  it('create answers 201 with the account and no secret; the list shows it with its teams', async () => {
    const s = await setup();

    const created = await s.call('POST', s.base, {
      cookie: s.cookies.admin,
      body: { name: 'Billing sync', teamIds: [s.f.teams.eng.id] },
    });

    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const body = (await created.json()) as { account: Record<string, unknown> };
    expect(Object.keys(body)).toEqual(['account']);
    expect(body.account).toMatchObject({
      name: 'Billing sync',
      teamIds: [s.f.teams.eng.id],
      deactivatedAt: null,
      tokens: [],
    });
    const listed = await s.call('GET', s.base, { cookie: s.cookies.admin });
    const { accounts } = (await listed.json()) as { accounts: Array<{ id: string }> };
    expect(accounts.map((a) => a.id)).toContain((body.account as { id: string }).id);
    expect(accounts).toHaveLength(2);
  });

  it('the secret is in the create-token answer only, never in a list, never in a later GET', async () => {
    const s = await setup();

    const created = await s.call('POST', `${s.base}/${s.accountId}/tokens`, {
      cookie: s.cookies.owner,
      body: { name: 'Rotation', rateLimitPerMinute: 120 },
    });

    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const { token, secret } = (await created.json()) as {
      token: { id: string; prefix: string; rateLimitPerMinute: number; name: string };
      secret: string;
    };
    expect(isWellFormedServiceToken(secret)).toBe(true);
    expect(token).toMatchObject({ name: 'Rotation', rateLimitPerMinute: 120 });
    expect(token.prefix).toBe(secret.slice(0, 11));
    for (let n = 0; n < 2; n++) {
      for (const role of ['owner', 'admin'] as const) {
        const text = await (await s.call('GET', s.base, { cookie: s.cookies[role] })).text();
        expect(text).toContain(token.id);
        expect(text).not.toContain(secret);
        expect(text).not.toContain(s.secret);
        expect(text.toLowerCase()).not.toContain('hash');
      }
    }
  });

  it('a token made through the route works on /api/v1 at once; revoking or deactivating ends it', async () => {
    const s = await setup();
    const me = (secret: string) =>
      s.call('GET', '/api/v1/me', { headers: { authorization: `Bearer ${secret}` } });
    const made = async () => {
      const res = await s.call('POST', `${s.base}/${s.accountId}/tokens`, {
        cookie: s.cookies.admin,
        body: { name: 'next' },
      });
      return (await res.json()) as { token: { id: string }; secret: string };
    };
    const old = s.secret;
    const next = await made();
    expect((await me(next.secret)).status).toBe(200);
    expect((await me(old)).status).toBe(200);

    // Rotation: the old one is revoked, the new one keeps working; the account's issues would stay editable.
    const revoked = await s.call('DELETE', `${s.base}/${s.accountId}/tokens/${s.tokenId}`, {
      cookie: s.cookies.admin,
    });
    expect(revoked.status).toBe(200);
    expect(
      ((await revoked.json()) as { token: { revokedAt: string | null } }).token.revokedAt,
    ).not.toBeNull();
    expect((await me(old)).status).toBe(401);
    expect((await me(next.secret)).status).toBe(200);

    const deactivated = await s.call('POST', `${s.base}/${s.accountId}/deactivate`, {
      cookie: s.cookies.admin,
    });
    expect(deactivated.status).toBe(200);
    expect((await me(next.secret)).status).toBe(401);
  });

  it('changing the teams answers the account; an unknown or hidden team is 404', async () => {
    const s = await setup();
    const admin = s.cookies.admin;

    const changed = await s.call('PUT', `${s.base}/${s.accountId}/teams`, {
      cookie: admin,
      body: { teamIds: [s.f.teams.eng.id] },
    });
    const hidden = await s.call('PUT', `${s.base}/${s.accountId}/teams`, {
      cookie: admin,
      body: { teamIds: [s.f.teams.ops.id] },
    });
    const unknown = await s.call('PUT', `${s.base}/${s.accountId}/teams`, {
      cookie: admin,
      body: { teamIds: ['99999999-9999-4999-8999-999999999999'] },
    });

    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { account: { teamIds: string[] } }).account.teamIds).toEqual([
      s.f.teams.eng.id,
    ]);
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await hidden.json()).toEqual(await unknown.json());
  });

  it('a bad body is 400 invalid_input, a bad id is 404, and nothing leaks into the answer', async () => {
    const s = await setup();
    const owner = s.cookies.owner;
    const bad: Array<[string, string, unknown]> = [
      ['POST', s.base, undefined],
      ['POST', s.base, {}],
      ['POST', s.base, { name: 'x' }],
      ['POST', s.base, { name: 'x', teamIds: [] }],
      ['POST', s.base, { name: '', teamIds: [s.f.teams.eng.id] }],
      ['POST', s.base, { name: 'x', teamIds: [s.f.teams.eng.id], role: 'admin' }],
      ['POST', s.base, { name: 'x', teamIds: ['nope'] }],
      ['PUT', `${s.base}/${s.accountId}/teams`, { teamIds: 'all' }],
      ['POST', `${s.base}/${s.accountId}/tokens`, {}],
      ['POST', `${s.base}/${s.accountId}/tokens`, { name: 'x', rateLimitPerMinute: 0 }],
      ['POST', `${s.base}/${s.accountId}/tokens`, { name: 'x', rateLimitPerMinute: 6001 }],
      ['POST', `${s.base}/${s.accountId}/tokens`, { name: 'x', rateLimitPerMinute: 1.5 }],
      ['POST', `${s.base}/${s.accountId}/tokens`, { name: 'x', expiresAt: 'never' }],
    ];
    for (const [method, path, body] of bad) {
      const res = await s.call(method, path, { cookie: owner, body });
      expect(res.status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_input');
    }
    const notJson = await s.t.request('POST', s.base, '{not json', { cookie: owner });
    expect(notJson.status).toBe(400);
    for (const path of [
      `${s.base}/not-a-uuid/teams`,
      `${s.base}/not-a-uuid/tokens`,
      `${s.base}/${s.accountId}/tokens/not-a-uuid`,
      `${s.base}/99999999-9999-4999-8999-999999999999/deactivate`,
    ]) {
      const method = path.includes('/tokens/')
        ? 'DELETE'
        : path.endsWith('/teams')
          ? 'PUT'
          : 'POST';
      const res = await s.call(method, path, {
        cookie: owner,
        body: path.endsWith('/teams')
          ? { teamIds: [] }
          : path.endsWith('/tokens')
            ? { name: 'x' }
            : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it('every answer is no-store, a refusal included', async () => {
    const s = await setup();

    for (const route of routes(s.f, s.base, s.accountId, s.tokenId)) {
      for (const cookie of [s.cookies.owner, s.cookies.guest, undefined]) {
        const res = await s.call(route.method, route.path, { cookie, body: route.body });
        expect(res.headers.get('cache-control'), `${route.name} ${res.status}`).toBe('no-store');
      }
    }
  });

  it('a service token cannot call these routes', async () => {
    const s = await setup();

    for (const route of routes(s.f, s.base, s.accountId, s.tokenId)) {
      const res = await s.call(route.method, route.path, {
        body: route.body,
        headers: { authorization: `Bearer ${s.secret}` },
      });
      expect(res.status, route.name).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'unauthenticated' });
    }
  });

  it('the CSRF guard applies: a write with no Origin is refused', async () => {
    const s = await setup();

    const res = await s.t.request(
      'POST',
      s.base,
      { name: 'x', teamIds: [s.f.teams.eng.id] },
      { cookie: s.cookies.owner, origin: null },
    );

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('bad_origin');
  });
});
