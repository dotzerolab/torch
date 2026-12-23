import { auditLog, mcpGrant, member, memberToken } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { McpConfig } from '../oauth/config.ts';
import { whileHolding } from '../oauth/test-app.ts';
import { actorOf, openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeConnection } from '../test/member-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMemberTokenAuth } from './authenticate.ts';
import { revokeConnection } from './connections.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[tokens/connections.test] SKIPPED the connection tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const bearer = (secret: string) =>
  new Request('http://localhost/mcp', { headers: { authorization: `Bearer ${secret}` } });

describe.skipIf(!databaseUrl)('revoking a connection', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f, auth: createMemberTokenAuth({ orm: db.orm }) };
  }

  it('a member revokes their own connection and its access token stops at the next call', async () => {
    const { db, f, auth } = await setup();
    const c = await makeConnection(db, f);
    expect(await auth.authenticate(bearer(c.secret))).not.toBeNull();

    const result = await revokeConnection(
      db.orm,
      await actorOf(db, f.workspaceId, f.members.member.id),
      c.grantId as string,
    );
    expect(result).toEqual({ ok: true, value: undefined });
    expect(await auth.authenticate(bearer(c.secret))).toBeNull();
    const [grant] = await db.orm
      .select()
      .from(mcpGrant)
      .where(eq(mcpGrant.id, c.grantId as string));
    expect(grant?.revokedAt).toBeInstanceOf(Date);
    const [token] = await db.orm.select().from(memberToken).where(eq(memberToken.id, c.tokenId));
    expect(token?.revokedAt).toBeInstanceOf(Date);
    const rows = (
      await db.orm.select().from(auditLog).where(eq(auditLog.workspaceId, f.workspaceId))
    ).filter((row) => row.action === 'mcp_grant.revoked');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorMemberId: f.members.member.id,
      targetType: 'mcp_grant',
      targetId: c.grantId,
      metadata: { reason: 'person_revoked', ownerId: f.members.member.id },
    });
  });

  it("an admin revokes another member's connection; a member cannot (404, and it keeps working)", async () => {
    const { db, f, auth } = await setup();
    const c = await makeConnection(db, f, { memberId: f.members.member.id });
    const stranger = await revokeConnection(
      db.orm,
      await actorOf(db, f.workspaceId, f.members.guest.id),
      c.grantId as string,
    );
    expect(stranger).toMatchObject({ ok: false, code: 'not_found', status: 404 });
    expect(await auth.authenticate(bearer(c.secret))).not.toBeNull();

    const byAdmin = await revokeConnection(
      db.orm,
      await actorOf(db, f.workspaceId, f.members.admin.id),
      c.grantId as string,
    );
    expect(byAdmin.ok).toBe(true);
    expect(await auth.authenticate(bearer(c.secret))).toBeNull();
    const rows = (
      await db.orm.select().from(auditLog).where(eq(auditLog.workspaceId, f.workspaceId))
    ).filter((row) => row.action === 'mcp_grant.revoked');
    expect(rows[0]).toMatchObject({
      actorMemberId: f.members.admin.id,
      metadata: { reason: 'admin_revoked' },
    });
  });

  it("takes the person's row before it revokes: it waits behind a holder of that row", async () => {
    const { db, f } = await setup();
    const c = await makeConnection(db, f);
    const actor = await actorOf(db, f.workspaceId, f.members.member.id);
    const grantRow = async () =>
      (
        await db.orm
          .select()
          .from(mcpGrant)
          .where(eq(mcpGrant.id, c.grantId as string))
      )[0];
    let whileHeld: Date | null | undefined;
    const result = await whileHolding(
      db,
      { workspaceId: f.workspaceId, memberId: f.members.member.id },
      async () => {},
      () => revokeConnection(db.orm, actor, c.grantId as string),
      async () => {
        whileHeld = (await grantRow())?.revokedAt;
      },
    );
    expect(whileHeld).toBeNull();
    expect(result.ok).toBe(true);
    expect((await grantRow())?.revokedAt).toBeInstanceOf(Date);
  });

  it('an unknown id, a malformed one and one of another workspace are all 404', async () => {
    const { db, f } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const foreign = await makeConnection(db, other);
    const owner = await actorOf(db, f.workspaceId, f.members.owner.id);
    for (const id of [
      'not-a-uuid',
      '00000000-0000-4000-8000-000000000000',
      foreign.grantId as string,
    ]) {
      expect(await revokeConnection(db.orm, owner, id), id).toMatchObject({
        ok: false,
        status: 404,
      });
    }
    const [untouched] = await db.orm
      .select()
      .from(mcpGrant)
      .where(eq(mcpGrant.id, foreign.grantId as string));
    expect(untouched?.revokedAt).toBeNull();
  });

  it('revoking twice succeeds and keeps the first time, with one audit row', async () => {
    const { db, f } = await setup();
    const c = await makeConnection(db, f);
    const actor = await actorOf(db, f.workspaceId, f.members.member.id);
    await revokeConnection(db.orm, actor, c.grantId as string);
    const [first] = await db.orm
      .select()
      .from(mcpGrant)
      .where(eq(mcpGrant.id, c.grantId as string));
    const again = await revokeConnection(db.orm, actor, c.grantId as string, {
      now: () => new Date(Date.now() + 60_000),
    });
    expect(again.ok).toBe(true);
    const [second] = await db.orm
      .select()
      .from(mcpGrant)
      .where(eq(mcpGrant.id, c.grantId as string));
    expect(second?.revokedAt?.getTime()).toBe(first?.revokedAt?.getTime());
    const rows = (
      await db.orm.select().from(auditLog).where(eq(auditLog.workspaceId, f.workspaceId))
    ).filter((row) => row.action === 'mcp_grant.revoked');
    expect(rows).toHaveLength(1);
  });

  it("an admin demoted since the request began no longer revokes others'", async () => {
    const { db, f } = await setup();
    const c = await makeConnection(db, f, { memberId: f.members.member.id });
    const admin = await actorOf(db, f.workspaceId, f.members.admin.id);
    await db.orm
      .update(member)
      .set({ role: 'member' })
      .where(and(eq(member.workspaceId, f.workspaceId), eq(member.id, f.members.admin.id)));
    expect(await revokeConnection(db.orm, admin, c.grantId as string)).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});

describe.skipIf(!databaseUrl)('connection routes', () => {
  const getDb = useSharedDatabase();

  async function setup(mcp?: McpConfig) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db, { mcp });
    const cookie = async (role: 'owner' | 'admin' | 'member' | 'guest') =>
      (await openSession(db.orm, f.workspaceId, f.members[role].id)).cookie;
    return { db, f, t, cookie, base: `/api/w/${f.workspaceId}/mcp` };
  }

  it('DELETE /connections/:id is 204, no-store, and the connection ends', async () => {
    const { db, f, t, cookie, base } = await setup();
    const c = await makeConnection(db, f);
    const res = await t.request('DELETE', `${base}/connections/${c.grantId}`, undefined, {
      cookie: await cookie('member'),
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const [grant] = await db.orm
      .select()
      .from(mcpGrant)
      .where(eq(mcpGrant.id, c.grantId as string));
    expect(grant?.revokedAt).toBeInstanceOf(Date);
  });

  it("DELETE of another member's connection is 404 for a member and 204 for an admin; without a session 401", async () => {
    const { db, f, t, cookie, base } = await setup();
    const c = await makeConnection(db, f, { memberId: f.members.member.id });
    const asGuest = await t.request('DELETE', `${base}/connections/${c.grantId}`, undefined, {
      cookie: await cookie('guest'),
    });
    expect(asGuest.status).toBe(404);
    const none = await t.request('DELETE', `${base}/connections/${c.grantId}`, undefined);
    expect(none.status).toBe(401);
    const asAdmin = await t.request('DELETE', `${base}/connections/${c.grantId}`, undefined, {
      cookie: await cookie('admin'),
    });
    expect(asAdmin.status).toBe(204);
  });

  it('a write from another origin is refused by the CSRF guard', async () => {
    const { db, f, t, cookie, base } = await setup();
    const c = await makeConnection(db, f);
    const res = await t.request('DELETE', `${base}/connections/${c.grantId}`, undefined, {
      cookie: await cookie('member'),
      origin: 'https://evil.example.test',
    });
    expect(res.status).toBe(403);
  });

  it('GET /status tells the settings page what this instance offers', async () => {
    const { t, cookie, base } = await setup({
      enabled: true,
      signingKey: new Uint8Array(48).fill(1),
      allowedOrigins: [],
    });
    const res = await t.request('GET', `${base}/status`, undefined, {
      cookie: await cookie('guest'),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      enabled: true,
      oauth: true,
      url: 'http://app.example.test/mcp',
      offeredScopes: ['read', 'write', 'handoffs'],
    });
  });

  it('GET /status: off when the operator turned MCP off, and without OAuth when there is no key', async () => {
    const off = await setup({
      enabled: false,
      signingKey: new Uint8Array(48).fill(1),
      allowedOrigins: [],
    });
    expect(
      await (
        await off.t.request('GET', `${off.base}/status`, undefined, {
          cookie: await off.cookie('member'),
        })
      ).json(),
    ).toMatchObject({
      enabled: false,
      oauth: false,
    });
    const noKey = await setup({ enabled: true, signingKey: null, allowedOrigins: [] });
    expect(
      await (
        await noKey.t.request('GET', `${noKey.base}/status`, undefined, {
          cookie: await noKey.cookie('member'),
        })
      ).json(),
    ).toMatchObject({
      enabled: true,
      oauth: false,
    });
    const defaults = await setup();
    expect(
      await (
        await defaults.t.request('GET', `${defaults.base}/status`, undefined, {
          cookie: await defaults.cookie('member'),
        })
      ).json(),
    ).toMatchObject({
      enabled: true,
      oauth: false,
    });
  });

  it('GET /status without a session is 401', async () => {
    const { t, base } = await setup();
    expect((await t.request('GET', `${base}/status`, undefined)).status).toBe(401);
  });
});
