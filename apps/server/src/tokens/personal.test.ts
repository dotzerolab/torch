import { auditLog, member, memberToken } from '@torch/shared/db/schema';
import { MAX_LIVE_PERSONAL_TOKENS } from '@torch/shared/mcp-access';
import { MCP_SCOPES } from '@torch/shared/mcp-scopes';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { actorOf, successOf } from '../test/admin-helpers.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeConnection, makePersonalToken } from '../test/member-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import type { ServiceResult } from '../util/result.ts';
import { createMemberTokenAuth } from './authenticate.ts';
import { generateSecret } from './format.ts';
import { createPersonalToken, listMcpAccess, revokePersonalToken } from './personal.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[tokens/personal.test] SKIPPED the personal token tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

/** The refusal of an answer as `{ code, status }`, or `'ok'`: one line per assertion. */
const refusal = (result: ServiceResult<unknown>) =>
  result.ok ? 'ok' : { code: result.code, status: result.status };
const input = (over: Record<string, unknown> = {}) => ({
  name: 'Laptop script',
  scopes: ['read', 'write'],
  ...over,
});
const bearer = (secret: string) =>
  new Request('http://localhost/mcp', { headers: { authorization: `Bearer ${secret}` } });

describe.skipIf(!databaseUrl)('personal access tokens', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const actors = {
      owner: await actorOf(db, f.workspaceId, f.members.owner.id),
      admin: await actorOf(db, f.workspaceId, f.members.admin.id),
      member: await actorOf(db, f.workspaceId, f.members.member.id),
      guest: await actorOf(db, f.workspaceId, f.members.guest.id),
    };
    return { db, f, ...actors, actors };
  }

  it('the secret is returned once and only its hash is stored', async () => {
    const { db, f, member: actor } = await setup();

    const { token, secret } = successOf(await createPersonalToken(db.orm, actor, input()));

    expect(secret).toMatch(/^trchp_[A-Za-z0-9_-]{43}$/);
    expect(token).toMatchObject({
      memberId: f.members.member.id,
      name: 'Laptop script',
      scopes: ['read', 'write'],
      prefix: secret.slice(0, 10),
      lastUsedAt: null,
      revokedAt: null,
    });
    expect(Object.keys(token).sort()).toEqual(
      [
        'createdAt',
        'expiresAt',
        'id',
        'lastUsedAt',
        'memberId',
        'name',
        'prefix',
        'revokedAt',
        'scopes',
      ].sort(),
    );
    // The row holds no column equal to the secret, and the hash is the one of the secret.
    const [row] = await db.orm.select().from(memberToken).where(eq(memberToken.id, token.id));
    expect(row).toBeDefined();
    for (const value of Object.values(row ?? {})) expect(value).not.toBe(secret);
    expect(JSON.stringify(row)).not.toContain(secret);
    // Nothing the service shows later holds it either.
    const listed = successOf(await listMcpAccess(db.orm, actor, {}));
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain(row?.tokenHash ?? 'x');
  });

  it('a new token authenticates, as the person, with the name as client name', async () => {
    const { db, f, member: actor } = await setup();
    const { secret } = successOf(await createPersonalToken(db.orm, actor, input()));

    const caller = await createMemberTokenAuth({ orm: db.orm }).authenticate(bearer(secret));

    expect(caller?.actor.memberId).toBe(f.members.member.id);
    expect(caller?.clientName).toBe('Laptop script');
    expect(caller?.scopes).toEqual(['read', 'write']);
  });

  it('the lifetime is 90 days by default, and 30 or 365 on request', async () => {
    const { db, member: actor } = await setup();
    const at = new Date('2030-03-01T12:00:00.000Z');
    const days = async (over: Record<string, unknown>) => {
      const { token } = successOf(
        await createPersonalToken(db.orm, actor, input(over), { now: () => at }),
      );
      return (new Date(token.expiresAt).getTime() - at.getTime()) / 86_400_000;
    };

    expect(await days({})).toBe(90);
    expect(await days({ expiresInDays: 30 })).toBe(30);
    expect(await days({ expiresInDays: 365 })).toBe(365);
    expect(
      refusal(await createPersonalToken(db.orm, actor, input({ expiresInDays: 400 }))),
    ).toEqual({
      code: 'invalid_input',
      status: 400,
    });
  });

  it('every role may make a token for read, write and handoffs, and none for admin', async () => {
    const { db, actors } = await setup();

    for (const [role, actor] of Object.entries(actors)) {
      successOf(
        await createPersonalToken(
          db.orm,
          actor,
          input({ name: `For ${role}`, scopes: ['read', 'write', 'handoffs'] }),
        ),
      );
    }
  });

  it('a guest cannot create a token with admin, and neither can an owner while admin is not offered', async () => {
    const { db, guest, owner, admin } = await setup();

    for (const actor of [guest, admin, owner]) {
      expect(
        refusal(await createPersonalToken(db.orm, actor, input({ scopes: ['read', 'admin'] }))),
        actor.role,
      ).toEqual({ code: 'scope_not_allowed', status: 422 });
    }
    const rows = await db.orm
      .select()
      .from(memberToken)
      .where(eq(memberToken.createdBy, guest.memberId));
    expect(rows).toEqual([]);
  });

  it('a token made with admin allowed would still be cut by the role at its calls', async () => {
    const { db, owner } = await setup();
    const widened = { offered: MCP_SCOPES };

    const { secret } = successOf(
      await createPersonalToken(db.orm, owner, input({ scopes: ['read', 'admin'] }), widened),
    );

    const caller = await createMemberTokenAuth({ orm: db.orm, offered: MCP_SCOPES }).authenticate(
      bearer(secret),
    );
    expect(caller?.scopes).toEqual(['read', 'admin']);
    const unwidened = await createMemberTokenAuth({ orm: db.orm }).authenticate(bearer(secret));
    expect(unwidened?.scopes).toEqual(['read']);
  });

  it('invalid input is 400 and writes nothing', async () => {
    const { db, member: actor } = await setup();
    const before = await db.orm
      .select()
      .from(memberToken)
      .where(eq(memberToken.createdBy, actor.memberId));

    for (const bad of [
      null,
      'x',
      {},
      input({ name: '' }),
      input({ name: 'a\u202Eb' }),
      input({ scopes: [] }),
      input({ scopes: ['read', 'delete'] }),
      input({ extra: 1 }),
    ]) {
      expect(refusal(await createPersonalToken(db.orm, actor, bad)), JSON.stringify(bad)).toEqual({
        code: 'invalid_input',
        status: 400,
      });
    }
    const after = await db.orm
      .select()
      .from(memberToken)
      .where(eq(memberToken.createdBy, actor.memberId));
    expect(after).toHaveLength(before.length);
  });

  it('the 21st live token is refused, and a revoked or expired one does not count', async () => {
    const { db, f, member: actor } = await setup();
    const first = successOf(await createPersonalToken(db.orm, actor, input({ name: 'n0' })));
    for (let n = 1; n < MAX_LIVE_PERSONAL_TOKENS; n += 1) {
      successOf(await createPersonalToken(db.orm, actor, input({ name: `n${n}` })));
    }

    expect(refusal(await createPersonalToken(db.orm, actor, input({ name: 'one more' })))).toEqual({
      code: 'too_many_tokens',
      status: 422,
    });
    // Revoking one frees a place.
    successOf(await revokePersonalToken(db.orm, actor, first.token.id));
    successOf(await createPersonalToken(db.orm, actor, input({ name: 'again' })));
    expect(refusal(await createPersonalToken(db.orm, actor, input({ name: 'too many' })))).toEqual({
      code: 'too_many_tokens',
      status: 422,
    });
    // An expired one frees a place too.
    await db.orm
      .update(memberToken)
      .set({ expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 86_400_000) })
      .where(and(eq(memberToken.memberId, actor.memberId), eq(memberToken.name, 'n1')));
    successOf(await createPersonalToken(db.orm, actor, input({ name: 'after expiry' })));
    // Another person's tokens are their own count.
    successOf(
      await createPersonalToken(
        db.orm,
        await actorOf(db, f.workspaceId, f.members.guest.id),
        input({ name: 'guest token' }),
      ),
    );
  });

  it('twenty tokens made at the same time never make a 21st', async () => {
    const { db, member: actor } = await setup();

    const results = await Promise.all(
      Array.from({ length: MAX_LIVE_PERSONAL_TOKENS + 5 }, (_, n) =>
        createPersonalToken(db.orm, actor, input({ name: `race ${n}` })),
      ),
    );

    expect(results.filter((r) => r.ok)).toHaveLength(MAX_LIVE_PERSONAL_TOKENS);
    const rows = await db.orm
      .select()
      .from(memberToken)
      .where(eq(memberToken.memberId, actor.memberId));
    expect(rows).toHaveLength(MAX_LIVE_PERSONAL_TOKENS);
  });

  it('a deactivated person makes no token, even with a request that was already resolved', async () => {
    const { db, f, member: actor } = await setup();
    await db.orm
      .update(member)
      .set({ deactivatedAt: new Date() })
      .where(eq(member.id, f.members.member.id));

    expect(refusal(await createPersonalToken(db.orm, actor, input()))).toEqual({
      code: 'forbidden',
      status: 403,
    });
  });

  it('a member demoted after the request was resolved cannot take admin or keep a stale role', async () => {
    const { db, f, admin } = await setup();
    await db.orm.update(member).set({ role: 'member' }).where(eq(member.id, f.members.admin.id));

    // The actor the request carried is an admin; the database says member. Nothing about scopes changes (admin is
    // not offered), but the role is the database's: a widened offer would be cut here too.
    const result = await createPersonalToken(db.orm, admin, input({ scopes: ['read', 'admin'] }), {
      offered: MCP_SCOPES,
    });
    expect(refusal(result)).toEqual({ code: 'scope_not_allowed', status: 422 });
  });

  it('the audit entry has scopes and lifetime and no name', async () => {
    const { db, f, member: actor } = await setup();
    const { token } = successOf(
      await createPersonalToken(
        db.orm,
        actor,
        input({ name: 'Secret project laptop', scopes: ['read', 'handoffs'], expiresInDays: 30 }),
      ),
    );

    const rows = await db.orm
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.workspaceId, f.workspaceId), eq(auditLog.targetId, token.id)));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'personal_token.created',
      targetType: 'member_token',
      actorMemberId: f.members.member.id,
      metadata: { scopes: 'read handoffs', expiresInDays: 30 },
    });
    expect(JSON.stringify(rows[0])).not.toContain('Secret project');
  });

  it("a member cannot list or revoke another member's token (404)", async () => {
    const { db, f, member: actor, guest } = await setup();
    const others = await makePersonalToken(db, f, { memberId: f.members.owner.id });
    const mine = successOf(await createPersonalToken(db.orm, actor, input()));

    const listed = successOf(await listMcpAccess(db.orm, actor, {}));
    expect(listed.tokens.map((t) => t.id)).toEqual([mine.token.id]);
    expect(refusal(await revokePersonalToken(db.orm, actor, others.tokenId))).toEqual({
      code: 'not_found',
      status: 404,
    });
    // The answer is the one for a token that does not exist, and nothing was revoked.
    expect(
      refusal(await revokePersonalToken(db.orm, actor, '00000000-0000-4000-8000-000000000000')),
    ).toEqual({ code: 'not_found', status: 404 });
    expect(refusal(await revokePersonalToken(db.orm, guest, others.tokenId))).toEqual({
      code: 'not_found',
      status: 404,
    });
    const [row] = await db.orm.select().from(memberToken).where(eq(memberToken.id, others.tokenId));
    expect(row?.revokedAt).toBeNull();
    expect(refusal(await revokePersonalToken(db.orm, actor, 'not-a-uuid'))).toEqual({
      code: 'not_found',
      status: 404,
    });
  });

  it('a token of another workspace is a 404 for an owner too', async () => {
    const { db, owner } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const foreign = await makePersonalToken(db, other);

    expect(refusal(await revokePersonalToken(db.orm, owner, foreign.tokenId))).toEqual({
      code: 'not_found',
      status: 404,
    });
    const all = successOf(await listMcpAccess(db.orm, owner, { all: true }));
    expect(all.tokens.map((t) => t.id)).not.toContain(foreign.tokenId);
  });

  it('an admin lists every member token with all=1 and a member gets 403', async () => {
    const { db, f, member: actor, admin, owner, guest } = await setup();
    const a = await makePersonalToken(db, f, { memberId: f.members.member.id });
    const b = await makePersonalToken(db, f, { memberId: f.members.guest.id });

    for (const who of [admin, owner]) {
      const all = successOf(await listMcpAccess(db.orm, who, { all: true }));
      expect(all.tokens.map((t) => t.id).sort()).toEqual([a.tokenId, b.tokenId].sort());
      // Metadata only.
      expect(JSON.stringify(all)).not.toContain(a.secret);
    }
    for (const who of [actor, guest]) {
      expect(refusal(await listMcpAccess(db.orm, who, { all: true })), who.role).toEqual({
        code: 'forbidden',
        status: 403,
      });
    }
    // Without `all`, an admin sees only their own.
    expect(successOf(await listMcpAccess(db.orm, admin, {})).tokens).toEqual([]);
  });

  it('an admin revokes the token of a member, and the token stops working', async () => {
    const { db, f, admin } = await setup();
    const made = await makePersonalToken(db, f, { memberId: f.members.member.id });
    const auth = createMemberTokenAuth({ orm: db.orm });
    expect(await auth.authenticate(bearer(made.secret))).not.toBeNull();

    successOf(await revokePersonalToken(db.orm, admin, made.tokenId));

    expect(await auth.authenticate(bearer(made.secret))).toBeNull();
  });

  it('revoking twice is fine, keeps the first time and writes one audit entry', async () => {
    const { db, f, member: actor } = await setup();
    const { token, secret } = successOf(await createPersonalToken(db.orm, actor, input()));
    const auth = createMemberTokenAuth({ orm: db.orm });
    expect(await auth.authenticate(bearer(secret))).not.toBeNull();

    successOf(await revokePersonalToken(db.orm, actor, token.id));
    const [first] = await db.orm.select().from(memberToken).where(eq(memberToken.id, token.id));
    successOf(await revokePersonalToken(db.orm, actor, token.id));
    const [second] = await db.orm.select().from(memberToken).where(eq(memberToken.id, token.id));

    expect(first?.revokedAt).toBeInstanceOf(Date);
    expect(second?.revokedAt?.toISOString()).toBe(first?.revokedAt?.toISOString());
    expect(await auth.authenticate(bearer(secret))).toBeNull();
    const audit = await db.orm
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.workspaceId, f.workspaceId),
          eq(auditLog.targetId, token.id),
          eq(auditLog.action, 'personal_token.revoked'),
        ),
      );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({});
  });

  it('the list holds live tokens and tokens that ended less than 90 days ago, newest first', async () => {
    const { db, f, member: actor } = await setup();
    const day = 86_400_000;
    const clock = new Date('2030-06-01T00:00:00.000Z');
    const long = await makePersonalToken(db, f, {
      name: 'ended long ago',
      now: new Date(clock.getTime() - 200 * day),
      expiresInMs: 100 * day,
    });
    const recent = await makePersonalToken(db, f, {
      name: 'ended recently',
      now: new Date(clock.getTime() - 100 * day),
      expiresInMs: 30 * day,
    });
    const revokedLong = await makePersonalToken(db, f, {
      name: 'revoked long ago',
      now: new Date(clock.getTime() - 300 * day),
      expiresInMs: 600 * day,
    });
    await db.orm
      .update(memberToken)
      .set({ revokedAt: new Date(clock.getTime() - 120 * day) })
      .where(eq(memberToken.id, revokedLong.tokenId));
    const live = await makePersonalToken(db, f, {
      name: 'live',
      now: clock,
      expiresInMs: 30 * day,
    });

    const listed = successOf(await listMcpAccess(db.orm, actor, {}, { now: () => clock }));

    expect(listed.tokens.map((t) => t.name)).toEqual(['live', 'ended recently']);
    expect(listed.tokens.map((t) => t.id)).toEqual([live.tokenId, recent.tokenId]);
    expect(listed.tokens.map((t) => t.id)).not.toContain(long.tokenId);
    expect(listed.connections).toEqual([]);
  });

  it('connections are listed beside the tokens, with the same visibility', async () => {
    const { db, f, member: actor, admin } = await setup();
    const own = await makeConnection(db, f, { memberId: f.members.member.id });
    const others = await makeConnection(db, f, { memberId: f.members.guest.id });

    const mine = successOf(await listMcpAccess(db.orm, actor, {}));
    const all = successOf(await listMcpAccess(db.orm, admin, { all: true }));

    expect(mine.connections.map((c) => c.id)).toEqual([own.grantId]);
    expect(all.connections.map((c) => c.id).sort()).toEqual([own.grantId, others.grantId].sort());
    expect(mine.connections[0]).toMatchObject({
      memberId: f.members.member.id,
      clientName: 'Example client',
      clientKind: 'cimd',
      redirectHost: 'client.example.test',
      revokedAt: null,
    });
    // The access tokens of a connection are not personal tokens and are not listed as such.
    expect(mine.tokens).toEqual([]);
  });

  describe('one member, ?member=', () => {
    it("lists one member's tokens and connections, even when 500 newer rows of other people exist", async () => {
      const { db, f, admin } = await setup();
      const day = 86_400_000;
      const older = new Date(Date.now() - 10 * day);
      const target = await makePersonalToken(db, f, {
        memberId: f.members.member.id,
        name: 'Old but wanted',
        now: older,
      });
      const targetGrant = await makeConnection(db, f, {
        memberId: f.members.member.id,
        now: older,
      });
      // 501 newer rows of somebody else: they fill the page of an "everybody" list.
      const rows = Array.from({ length: 501 }, (_, i) => {
        const made = generateSecret('personal');
        return {
          workspaceId: f.workspaceId,
          memberId: f.members.guest.id,
          kind: 'personal' as const,
          name: `noise ${i}`,
          prefix: made.prefix,
          tokenHash: made.hash,
          scopes: ['read' as const],
          createdBy: f.members.guest.id,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 30 * day),
        };
      });
      await db.orm.insert(memberToken).values(rows);

      const everybody = successOf(await listMcpAccess(db.orm, admin, { all: true }));
      expect(everybody.tokens).toHaveLength(500);
      expect(everybody.tokens.map((t) => t.id)).not.toContain(target.tokenId);

      const one = successOf(await listMcpAccess(db.orm, admin, { memberId: f.members.member.id }));
      expect(one.tokens.map((t) => t.id)).toEqual([target.tokenId]);
      expect(one.connections.map((c) => c.id)).toEqual([targetGrant.grantId]);
    });

    it('an owner or admin may ask for anybody in the workspace, and a person for themself', async () => {
      const { db, f, admin, owner, member: actor } = await setup();
      const mine = await makePersonalToken(db, f, { memberId: f.members.member.id });
      await makePersonalToken(db, f, { memberId: f.members.guest.id });

      for (const who of [admin, owner]) {
        const one = successOf(await listMcpAccess(db.orm, who, { memberId: f.members.member.id }));
        expect(
          one.tokens.map((t) => t.id),
          who.role,
        ).toEqual([mine.tokenId]);
      }
      const self = successOf(await listMcpAccess(db.orm, actor, { memberId: f.members.member.id }));
      expect(self.tokens.map((t) => t.id)).toEqual([mine.tokenId]);
    });

    it("a member and a guest cannot ask for somebody else's: the answer is the one for nobody (404)", async () => {
      const { db, f, member: actor, guest } = await setup();
      await makePersonalToken(db, f, { memberId: f.members.owner.id });
      for (const who of [actor, guest]) {
        expect(
          refusal(await listMcpAccess(db.orm, who, { memberId: f.members.owner.id })),
          who.role,
        ).toEqual({
          code: 'not_found',
          status: 404,
        });
        expect(
          refusal(await listMcpAccess(db.orm, who, { memberId: crypto.randomUUID() })),
        ).toEqual({
          code: 'not_found',
          status: 404,
        });
      }
    });

    it('an unknown id, a malformed id and a member of another workspace are 404 for an owner too', async () => {
      const { db, owner } = await setup();
      const other = await createWorkspaceFixture(db.orm);
      for (const id of [crypto.randomUUID(), 'not-an-id', other.members.member.id]) {
        expect(refusal(await listMcpAccess(db.orm, owner, { memberId: id })), id).toEqual({
          code: 'not_found',
          status: 404,
        });
      }
    });
  });
});
