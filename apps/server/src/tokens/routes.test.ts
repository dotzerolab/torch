import { memberToken } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeConnection, makePersonalToken } from '../test/member-tokens.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMemberTokenAuth } from './authenticate.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[tokens/routes.test] SKIPPED the personal token route tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const ROLES = ['owner', 'admin', 'member', 'guest'] as const;

describe.skipIf(!databaseUrl)('personal token routes', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db);
    const cookies = {} as Record<(typeof ROLES)[number], string>;
    for (const role of ROLES) {
      cookies[role] = (await openSession(db.orm, f.workspaceId, f.members[role].id)).cookie;
    }
    const base = `/api/w/${f.workspaceId}/mcp`;
    const call = (
      method: string,
      path: string,
      o: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
    ) => t.request(method, path, o.body, { cookie: o.cookie, headers: o.headers });
    return { db, f, t, cookies, base, call };
  }

  it('the secret is in the body of the answer that makes the token, once, and the answer is not cacheable', async () => {
    const { call, base, cookies, db } = await setup();

    const made = await call('POST', `${base}/tokens`, {
      cookie: cookies.member,
      body: { name: 'Laptop', scopes: ['read', 'write'] },
    });
    const body = (await made.json()) as { token: { id: string; prefix: string }; secret: string };

    expect(made.status).toBe(201);
    expect(made.headers.get('cache-control')).toBe('no-store');
    expect(body.secret).toMatch(/^trchp_[A-Za-z0-9_-]{43}$/);
    expect(body.token.prefix).toBe(body.secret.slice(0, 10));
    // Nothing else shows it: not the list, not a second read.
    const listed = await call('GET', `${base}/access`, { cookie: cookies.member });
    const text = await listed.text();
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(text).not.toContain(body.secret);
    expect(text).toContain(body.token.id);
    // The token works at the endpoint it is for.
    const auth = createMemberTokenAuth({ orm: db.orm });
    const caller = await auth.authenticate(
      new Request('http://localhost/mcp', { headers: { authorization: `Bearer ${body.secret}` } }),
    );
    expect(caller?.tokenId).toBe(body.token.id);
  });

  it('a refusal and a revoke are not cacheable either, and a revoke answers 204 with no body', async () => {
    const { call, base, cookies, db, f } = await setup();
    const own = await makePersonalToken(db, f, { memberId: f.members.member.id });

    const refused = await call('POST', `${base}/tokens`, {
      cookie: cookies.member,
      body: { name: 'x', scopes: ['admin'] },
    });
    const revoked = await call('DELETE', `${base}/tokens/${own.tokenId}`, {
      cookie: cookies.member,
    });

    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: 'scope_not_allowed' });
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(revoked.status).toBe(204);
    expect(revoked.headers.get('cache-control')).toBe('no-store');
    expect(await revoked.text()).toBe('');
    const [row] = await db.orm.select().from(memberToken).where(eq(memberToken.id, own.tokenId));
    expect(row?.revokedAt).toBeInstanceOf(Date);
  });

  it('a bad body is 400 and a body that is not JSON is 400', async () => {
    const { call, base, cookies } = await setup();

    for (const body of [{}, { name: '', scopes: ['read'] }, { name: 'x', scopes: [] }, 'x']) {
      const res = await call('POST', `${base}/tokens`, { cookie: cookies.member, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('no bearer token reaches these routes: personal, access and service tokens are 401, even beside no cookie', async () => {
    const { call, base, db, f } = await setup();
    const personal = await makePersonalToken(db, f);
    const access = await makeConnection(db, f);
    const service = await makeServiceToken(db, f);
    const routes: Array<[string, string, unknown?]> = [
      ['GET', `${base}/access`],
      ['GET', `${base}/access?all=1`],
      ['POST', `${base}/tokens`, { name: 'x', scopes: ['read'] }],
      ['DELETE', `${base}/tokens/${personal.tokenId}`],
    ];

    for (const secret of [personal.secret, access.secret, service.secret]) {
      for (const [method, path, body] of routes) {
        const res = await call(method, path, {
          body,
          headers: { authorization: `Bearer ${secret}` },
        });
        expect(res.status, `${method} ${path}`).toBe(401);
      }
    }
    const [row] = await db.orm
      .select()
      .from(memberToken)
      .where(eq(memberToken.id, personal.tokenId));
    expect(row?.revokedAt).toBeNull();
  });

  it('a session of another workspace on this workspace URL is 401', async () => {
    const { call, base, db } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const cookie = (await openSession(db.orm, other.workspaceId, other.members.owner.id)).cookie;

    expect((await call('GET', `${base}/access`, { cookie })).status).toBe(401);
  });

  it('all=1 is for owners and admins, and a guest or member answers 403 with the same body as any refusal', async () => {
    const { call, base, cookies } = await setup();

    for (const role of ['owner', 'admin'] as const) {
      expect((await call('GET', `${base}/access?all=1`, { cookie: cookies[role] })).status).toBe(
        200,
      );
    }
    for (const role of ['member', 'guest'] as const) {
      const res = await call('GET', `${base}/access?all=1`, { cookie: cookies[role] });
      expect(res.status, role).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden' });
    }
  });

  it('?member= shows one member to an owner or admin, and answers like /calls?member= otherwise', async () => {
    const { call, base, cookies, db, f } = await setup();
    const mine = await makePersonalToken(db, f, { memberId: f.members.member.id });
    await makePersonalToken(db, f, { memberId: f.members.guest.id });
    const ask = (role: (typeof ROLES)[number], member: string) =>
      call('GET', `${base}/access?member=${member}`, { cookie: cookies[role] });

    for (const role of ['owner', 'admin'] as const) {
      const res = await ask(role, f.members.member.id);
      expect(res.status, role).toBe(200);
      const body = (await res.json()) as { tokens: { id: string }[] };
      expect(body.tokens.map((t) => t.id)).toEqual([mine.tokenId]);
    }
    expect((await ask('member', f.members.member.id)).status).toBe(200);
    for (const role of ['member', 'guest'] as const) {
      const res = await ask(role, f.members.owner.id);
      expect(res.status, role).toBe(404);
      expect(await res.json()).toMatchObject({ error: 'not_found' });
    }
    for (const id of [crypto.randomUUID(), 'not-an-id']) {
      expect((await ask('admin', id)).status, id).toBe(404);
    }
  });
});
