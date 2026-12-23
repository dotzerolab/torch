import { randomUUID } from 'node:crypto';
import { mcpGrant, member, memberToken, team } from '@torch/shared/db/schema';
import { MCP_SCOPES } from '@torch/shared/mcp-scopes';
import { canSeeTeam } from '@torch/shared/permissions';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashToken } from '../auth/tokens.ts';
import type { Orm } from '../db.ts';
import { issueRefreshToken } from '../oauth/refresh-token.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeConnection, makePersonalToken } from '../test/member-tokens.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { generateServiceToken } from '../v1/token-format.ts';
import { createMemberTokenAuth } from './authenticate.ts';
import { generateSecret } from './format.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[tokens/authenticate.test] SKIPPED the bearer authentication tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const request = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/mcp', { method: 'POST', headers });
const bearer = (secret: string) => request({ authorization: `Bearer ${secret}` });

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!databaseUrl)('bearer authentication of member tokens', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f, auth: createMemberTokenAuth({ orm: db.orm }) };
  }

  it('a valid personal token gives an mcp actor with the token name as client name', async () => {
    const { db, f, auth } = await setup();
    const { secret, tokenId } = await makePersonalToken(db, f, {
      name: 'Laptop script',
      scopes: ['read', 'write'],
    });

    const caller = await auth.authenticate(bearer(secret));

    expect(caller).not.toBeNull();
    expect(caller?.actor.client).toBe('mcp');
    expect(caller?.actor.clientName).toBe('Laptop script');
    expect(caller?.clientName).toBe('Laptop script');
    expect(caller?.actor.memberId).toBe(f.members.member.id);
    expect(caller?.actor.workspaceId).toBe(f.workspaceId);
    expect(caller?.actor.role).toBe('member');
    expect(caller?.kind).toBe('personal');
    expect(caller?.tokenId).toBe(tokenId);
    expect(caller?.grantId).toBeNull();
    expect(caller?.scopes).toEqual(['read', 'write']);
    expect(caller?.rateLimitPerMinute).toBe(120);
  });

  it('a long token name is cut to the 64 characters the activity columns hold', async () => {
    const { db, f, auth } = await setup();
    const { secret } = await makePersonalToken(db, f, { name: `${'é'.repeat(79)}x` });

    const caller = await auth.authenticate(bearer(secret));

    expect(caller?.clientName).toBe('é'.repeat(64));
    expect(caller?.actor.clientName).toBe('é'.repeat(64));
  });

  it('an oauth access token gives the grant client name and scopes', async () => {
    const { db, f, auth } = await setup();
    const { secret, tokenId, grantId } = await makeConnection(db, f, {
      clientName: 'Example client',
      scopes: ['read', 'handoffs'],
    });

    const caller = await auth.authenticate(bearer(secret));

    expect(caller?.kind).toBe('oauth');
    expect(caller?.clientName).toBe('Example client');
    expect(caller?.actor.clientName).toBe('Example client');
    expect(caller?.actor.client).toBe('mcp');
    expect(caller?.scopes).toEqual(['read', 'handoffs']);
    expect(caller?.tokenId).toBe(tokenId);
    expect(caller?.grantId).toBe(grantId);
  });

  it('an access token never exceeds the scopes of its grant', async () => {
    const { db, f, auth } = await setup();
    const { secret } = await makeConnection(db, f, {
      scopes: ['read', 'write', 'handoffs'],
      grantScopes: ['read'],
    });

    expect((await auth.authenticate(bearer(secret)))?.scopes).toEqual(['read']);
  });

  it('revoked, expired, unknown, malformed, two Authorization headers, a cookie only, Basic scheme all answer null', async () => {
    const { db, f, auth } = await setup();
    const good = await makePersonalToken(db, f);
    const revoked = await makePersonalToken(db, f);
    await db.orm
      .update(memberToken)
      .set({ revokedAt: new Date() })
      .where(eq(memberToken.id, revoked.tokenId));
    const expired = await makePersonalToken(db, f, {
      now: new Date(Date.now() - 2 * 86_400_000),
      expiresInMs: 86_400_000,
    });
    const twice = new Headers();
    twice.append('authorization', `Bearer ${good.secret}`);
    twice.append('authorization', `Bearer ${good.secret}`);
    const access = generateSecret('access').secret;

    const cases: Array<[string, Request]> = [
      ['no header', request()],
      [
        'Basic',
        request({ authorization: `Basic ${Buffer.from(`a:${good.secret}`).toString('base64')}` }),
      ],
      ['the token as a bare value', request({ authorization: good.secret })],
      ['a cookie only', request({ cookie: `sid=${good.secret}; token=${good.secret}` })],
      ['two headers', new Request('http://localhost/mcp', { method: 'POST', headers: twice })],
      ['a truncated token', bearer(good.secret.slice(0, -1))],
      ['a token with a trailing character', bearer(`${good.secret}x`)],
      ['garbage', bearer('not a token')],
      ['an empty bearer', request({ authorization: 'Bearer ' })],
      ['an unknown personal token', bearer(generateSecret('personal').secret)],
      ['an unknown access token', bearer(access)],
      [
        'a refresh token',
        bearer(issueRefreshToken(new Uint8Array(32).fill(7), randomUUID()).secret),
      ],
      ['an authorization code', bearer(generateSecret('code').secret)],
      ['a revoked token', bearer(revoked.secret)],
      ['an expired token', bearer(expired.secret)],
    ];
    expect(await auth.authenticate(bearer(good.secret))).not.toBeNull();
    for (const [name, req] of cases) expect(await auth.authenticate(req), name).toBeNull();
    // The valid token keeps working: none of the above touched it.
    expect(await auth.authenticate(bearer(good.secret))).not.toBeNull();
  });

  it('a malformed value never reaches the database', async () => {
    const touched: string[] = [];
    const orm = new Proxy({} as Orm, {
      get(_target, property) {
        touched.push(String(property));
        throw new Error('the database was used');
      },
    });
    const auth = createMemberTokenAuth({ orm });

    for (const value of [
      undefined,
      'Bearer',
      'Bearer x',
      `Bearer ${issueRefreshToken(new Uint8Array(32).fill(7), randomUUID()).secret}`,
      `Bearer ${generateSecret('code').secret}`,
      `Bearer ${generateServiceToken().secret}`,
      'Basic abc',
      'trchp_x',
    ]) {
      const req = value === undefined ? request() : request({ authorization: value });
      expect(await auth.authenticate(req), String(value)).toBeNull();
    }
    expect(touched).toEqual([]);
  });

  it('a service token is refused, and a member token is no service token', async () => {
    const { db, f, auth } = await setup();
    const service = await makeServiceToken(db, f);

    expect(await auth.authenticate(bearer(service.secret))).toBeNull();
    // The row of a service account cannot be reached by a member token even if one were written for it.
    const personal = await makePersonalToken(db, f, { memberId: service.accountId });
    expect(await auth.authenticate(bearer(personal.secret))).toBeNull();
  });

  it('a token of one kind is refused when its row says the other kind', async () => {
    const { db, f, auth } = await setup();
    const personal = await makePersonalToken(db, f);
    const connection = await makeConnection(db, f);
    // A secret is looked up by the hash of the whole value, so a personal secret cannot be found as an access
    // token. Write a row under the hash of a personal secret that claims to be an access token of a grant.
    const swapped = generateSecret('personal');
    await db.orm.insert(memberToken).values({
      workspaceId: f.workspaceId,
      memberId: f.members.member.id,
      kind: 'oauth',
      grantId: connection.grantId,
      prefix: swapped.prefix,
      tokenHash: swapped.hash,
      scopes: ['read'],
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    expect(await auth.authenticate(bearer(personal.secret))).not.toBeNull();
    expect(await auth.authenticate(bearer(swapped.secret))).toBeNull();
  });

  it('a revoked token is refused at its next call', async () => {
    const { db, f, auth } = await setup();
    const { secret, tokenId } = await makePersonalToken(db, f);
    expect(await auth.authenticate(bearer(secret))).not.toBeNull();

    await db.orm
      .update(memberToken)
      .set({ revokedAt: new Date() })
      .where(eq(memberToken.id, tokenId));

    expect(await auth.authenticate(bearer(secret))).toBeNull();
  });

  it('a token is refused from its expiry second on', async () => {
    const { db, f } = await setup();
    const start = new Date('2030-01-01T10:00:00.000Z');
    const { secret } = await makePersonalToken(db, f, { now: start, expiresInMs: 60_000 });
    const clock = { at: new Date('2030-01-01T10:00:59.999Z') };
    const auth = createMemberTokenAuth({ orm: db.orm, now: () => new Date(clock.at) });

    expect(await auth.authenticate(bearer(secret))).not.toBeNull();
    clock.at = new Date('2030-01-01T10:01:00.000Z');
    expect(await auth.authenticate(bearer(secret))).toBeNull();
  });

  it('a token whose grant was revoked or has ended is refused', async () => {
    const { db, f, auth } = await setup();
    const revoked = await makeConnection(db, f);
    const ended = await makeConnection(db, f, {
      now: new Date(Date.now() - 2 * 86_400_000),
      grantExpiresInMs: 86_400_000,
      expiresInMs: 10 * 86_400_000,
    });
    const live = await makeConnection(db, f);
    expect(await auth.authenticate(bearer(revoked.secret))).not.toBeNull();

    await db.orm
      .update(mcpGrant)
      .set({ revokedAt: new Date() })
      .where(eq(mcpGrant.id, revoked.grantId as string));

    expect(await auth.authenticate(bearer(revoked.secret))).toBeNull();
    expect(await auth.authenticate(bearer(ended.secret))).toBeNull();
    expect(await auth.authenticate(bearer(live.secret))).not.toBeNull();
  });

  it("a deactivated member's token is refused", async () => {
    const { db, f, auth } = await setup();
    const personal = await makePersonalToken(db, f);
    const connection = await makeConnection(db, f);
    expect(await auth.authenticate(bearer(personal.secret))).not.toBeNull();

    await db.orm
      .update(member)
      .set({ deactivatedAt: new Date() })
      .where(eq(member.id, f.members.member.id));

    expect(await auth.authenticate(bearer(personal.secret))).toBeNull();
    expect(await auth.authenticate(bearer(connection.secret))).toBeNull();
  });

  it('a member removed from the workspace is refused', async () => {
    const { db, f, auth } = await setup();
    const { secret } = await makePersonalToken(db, f, { memberId: f.members.outsider.id });
    expect(await auth.authenticate(bearer(secret))).not.toBeNull();

    await db.orm.delete(member).where(eq(member.id, f.members.outsider.id));

    expect(await auth.authenticate(bearer(secret))).toBeNull();
  });

  it('a demoted admin loses admin scope at the next call', async () => {
    const { db, f } = await setup();
    const widened = createMemberTokenAuth({ orm: db.orm, offered: MCP_SCOPES });
    const { secret } = await makePersonalToken(db, f, {
      memberId: f.members.admin.id,
      scopes: ['read', 'admin'],
    });
    expect((await widened.authenticate(bearer(secret)))?.scopes).toEqual(['read', 'admin']);

    await db.orm.update(member).set({ role: 'member' }).where(eq(member.id, f.members.admin.id));

    const after = await widened.authenticate(bearer(secret));
    expect(after?.actor.role).toBe('member');
    expect(after?.scopes).toEqual(['read']);
  });

  it('admin is not usable in v1 even when a row holds it', async () => {
    const { db, f, auth } = await setup();
    const { secret } = await makePersonalToken(db, f, {
      memberId: f.members.owner.id,
      scopes: ['read', 'admin'],
    });

    expect((await auth.authenticate(bearer(secret)))?.scopes).toEqual(['read']);
  });

  it('a token left with no usable scope is refused', async () => {
    const { db, f, auth } = await setup();
    const { secret } = await makePersonalToken(db, f, { scopes: ['admin'] });

    expect(await auth.authenticate(bearer(secret))).toBeNull();
  });

  it('a member turned guest has role guest and only their teams at the next call', async () => {
    const { db, f, auth } = await setup();
    const { secret } = await makePersonalToken(db, f);
    const [outside] = await db.orm
      .insert(team)
      .values({ workspaceId: f.workspaceId, name: 'Design', key: 'DSN' })
      .returning();
    const access = { id: outside?.id as string, workspaceId: f.workspaceId, private: false };
    const before = await auth.authenticate(bearer(secret));
    expect(before?.actor.role).toBe('member');
    expect(canSeeTeam((before as NonNullable<typeof before>).actor, access)).toBe(true);

    await db.orm.update(member).set({ role: 'guest' }).where(eq(member.id, f.members.member.id));

    const after = await auth.authenticate(bearer(secret));
    expect(after?.actor.role).toBe('guest');
    expect(canSeeTeam((after as NonNullable<typeof after>).actor, access)).toBe(false);
    expect(after?.actor.teamIds.has(f.teams.eng.id)).toBe(true);
    // The scopes the guest may hold are unchanged: scopes narrow, they do not widen visibility.
    expect(after?.scopes).toEqual(['read', 'write']);
  });

  it('a token of another workspace authenticates only into its own workspace', async () => {
    const { db, f, auth } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const mine = await makePersonalToken(db, f);
    const theirs = await makePersonalToken(db, other);

    expect((await auth.authenticate(bearer(mine.secret)))?.actor.workspaceId).toBe(f.workspaceId);
    expect((await auth.authenticate(bearer(theirs.secret)))?.actor.workspaceId).toBe(
      other.workspaceId,
    );
  });

  it('last_used_at is written at most once a minute, on the token and on the grant', async () => {
    const { db, f } = await setup();
    const connection = await makeConnection(db, f);
    const clock = { at: new Date('2030-01-01T10:00:00.000Z') };
    const auth = createMemberTokenAuth({ orm: db.orm, now: () => new Date(clock.at) });
    const stamps = async () => {
      const [token] = await db.orm
        .select({ at: memberToken.lastUsedAt })
        .from(memberToken)
        .where(eq(memberToken.id, connection.tokenId));
      const [grant] = await db.orm
        .select({ at: mcpGrant.lastUsedAt })
        .from(mcpGrant)
        .where(eq(mcpGrant.id, connection.grantId as string));
      return [token?.at?.toISOString() ?? null, grant?.at?.toISOString() ?? null];
    };
    // The helper rows were made "now", the clock is far in the future: the token is valid there only if it lasts.
    await db.orm
      .update(memberToken)
      .set({ expiresAt: new Date('2031-01-01T00:00:00.000Z') })
      .where(eq(memberToken.id, connection.tokenId));
    await db.orm
      .update(mcpGrant)
      .set({ expiresAt: new Date('2031-01-01T00:00:00.000Z') })
      .where(eq(mcpGrant.id, connection.grantId as string));
    expect(await stamps()).toEqual([null, null]);

    await auth.authenticate(bearer(connection.secret));
    expect(await stamps()).toEqual(['2030-01-01T10:00:00.000Z', '2030-01-01T10:00:00.000Z']);

    clock.at = new Date('2030-01-01T10:00:30.000Z');
    await auth.authenticate(bearer(connection.secret));
    expect(await stamps()).toEqual(['2030-01-01T10:00:00.000Z', '2030-01-01T10:00:00.000Z']);

    clock.at = new Date('2030-01-01T10:01:01.000Z');
    await auth.authenticate(bearer(connection.secret));
    expect(await stamps()).toEqual(['2030-01-01T10:01:01.000Z', '2030-01-01T10:01:01.000Z']);

    // A clock that went back does not move it back.
    clock.at = new Date('2030-01-01T09:00:00.000Z');
    await auth.authenticate(bearer(connection.secret));
    expect(await stamps()).toEqual(['2030-01-01T10:01:01.000Z', '2030-01-01T10:01:01.000Z']);
  });

  it('a failed attempt stamps nothing', async () => {
    const { db, f, auth } = await setup();
    const { secret, tokenId } = await makePersonalToken(db, f);
    await db.orm
      .update(member)
      .set({ deactivatedAt: new Date() })
      .where(eq(member.id, f.members.member.id));

    expect(await auth.authenticate(bearer(secret))).toBeNull();

    const [row] = await db.orm.select().from(memberToken).where(eq(memberToken.id, tokenId));
    expect(row?.lastUsedAt).toBeNull();
  });

  it('no log line contains a token', async () => {
    const { db, f, auth } = await setup();
    const captured: string[] = [];
    const take = (...args: unknown[]) => {
      captured.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation(take);
    }
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      take(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      take(String(chunk));
      return true;
    });
    const secrets = [
      (await makePersonalToken(db, f)).secret,
      (await makeConnection(db, f)).secret,
      generateSecret('personal').secret,
      generateSecret('access').secret,
      generateServiceToken().secret,
    ];
    const revoked = await makePersonalToken(db, f);
    await db.orm
      .update(memberToken)
      .set({ revokedAt: new Date() })
      .where(eq(memberToken.id, revoked.tokenId));
    secrets.push(revoked.secret);

    for (const secret of secrets) await auth.authenticate(bearer(secret));
    // A failing database must not log the secret either: it only ever sees the hash.
    const broken = createMemberTokenAuth({
      orm: new Proxy({} as Orm, {
        get() {
          throw new Error('database down');
        },
      }),
    });
    for (const secret of secrets) await broken.authenticate(bearer(secret)).catch(() => null);
    vi.restoreAllMocks();

    expect(captured.join('\n')).not.toMatch(/trch/);
    for (const secret of secrets) expect(captured.join('\n')).not.toContain(hashToken(secret));
  });
});
