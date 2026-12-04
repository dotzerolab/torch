import { member, serviceToken, teamMember } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { generateToken } from '../auth/tokens.ts';
import type { Orm } from '../db.ts';
import {
  deactivateServiceAccount,
  revokeServiceToken,
  setServiceAccountTeams,
} from '../service-accounts/service.ts';
import { successOf } from '../test/admin-helpers.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createServiceTokenAuth } from './auth.ts';
import { generateServiceToken } from './token-format.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[v1/auth.test] SKIPPED the bearer authentication tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const request = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/v1/me', { headers });
const bearer = (secret: string) => request({ authorization: `Bearer ${secret}` });

describe.skipIf(!databaseUrl)('bearer authentication of service tokens', () => {
  const getDb = useSharedDatabase();

  async function setup(opts: { rateLimitPerMinute?: number } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f, {
      teamIds: [f.teams.eng.id, f.teams.ops.id],
      ...opts,
    });
    return { db, f, ...made, auth: createServiceTokenAuth({ orm: db.orm }) };
  }

  it('a valid token authenticates as the account with client api', async () => {
    const { f, auth, secret, accountId, tokenId } = await setup();

    const caller = await auth.authenticate(bearer(secret));

    expect(caller).not.toBeNull();
    expect(caller?.actor.client).toBe('api');
    expect(caller?.actor.role).toBe('guest');
    expect(caller?.actor.workspaceId).toBe(f.workspaceId);
    expect(caller?.actor.memberId).toBe(accountId);
    expect([...(caller?.actor.teamIds ?? [])].sort()).toEqual(
      [f.teams.eng.id, f.teams.ops.id].sort(),
    );
    expect(caller?.accountId).toBe(accountId);
    expect(caller?.tokenId).toBe(tokenId);
    expect(caller?.rateLimitPerMinute).toBe(300);
  });

  it('carries the limit the token was made with', async () => {
    const { auth, secret } = await setup({ rateLimitPerMinute: 5 });

    expect((await auth.authenticate(bearer(secret)))?.rateLimitPerMinute).toBe(5);
  });

  it('no header, Basic, a cookie only, a session token, a malformed token, an unknown token, a revoked token and a token of a deactivated account all answer null', async () => {
    const { db, f, auth, secret, tokenId, accountId, owner } = await setup();
    const revoked = await makeServiceToken(db, f);
    successOf(await revokeServiceToken(db.orm, owner, revoked.accountId, revoked.tokenId));
    const deactivated = await makeServiceToken(db, f);
    successOf(await deactivateServiceAccount(db.orm, owner, deactivated.accountId));
    expect(await auth.authenticate(bearer(secret))).not.toBeNull();

    const cases: Array<[string, Request]> = [
      ['no header', request()],
      [
        'Basic',
        request({ authorization: `Basic ${Buffer.from(`a:${secret}`).toString('base64')}` }),
      ],
      ['the token as a bare value', request({ authorization: secret })],
      ['a cookie only', request({ cookie: `sid=${secret}; token=${secret}` })],
      ['a session token', bearer(generateToken())],
      ['a token without the prefix', bearer(generateToken())],
      ['a truncated token', bearer(secret.slice(0, -1))],
      ['a token with a trailing character', bearer(`${secret}x`)],
      ['garbage', bearer('not a token')],
      ['an empty bearer', request({ authorization: 'Bearer ' })],
      ['an unknown token', bearer(generateServiceToken().secret)],
      ['a revoked token', bearer(revoked.secret)],
      ['a token of a deactivated account', bearer(deactivated.secret)],
    ];
    for (const [name, req] of cases) {
      expect(await auth.authenticate(req), name).toBeNull();
    }
    // The valid token keeps working: none of the above touched it.
    expect(await auth.authenticate(bearer(secret))).not.toBeNull();
    const [row] = await db.orm.select().from(serviceToken).where(eq(serviceToken.id, tokenId));
    expect(row?.revokedAt).toBeNull();
    expect(accountId).toBeTruthy();
  });

  it('a token that is not a service account token never authenticates, even with a valid hash row', async () => {
    const { db, f, auth, secret, accountId } = await setup();
    // A person's row cannot be reached: the join demands kind service. Prove it by flipping the account to a person
    // through SQL the schema checks allow (a service member must be a guest with the reserved address, a person
    // may be too).
    await db.orm.update(member).set({ kind: 'person' }).where(eq(member.id, accountId));

    expect(await auth.authenticate(bearer(secret))).toBeNull();
    await db.orm.update(member).set({ kind: 'service' }).where(eq(member.id, accountId));
    expect(await auth.authenticate(bearer(secret))).not.toBeNull();
    expect(f.workspaceId).toBeTruthy();
  });

  it('an upper-case Bearer scheme works, two Authorization headers or two spaces do not', async () => {
    const { auth, secret } = await setup();

    for (const scheme of ['bearer', 'BEARER', 'BeArEr']) {
      expect(
        await auth.authenticate(request({ authorization: `${scheme} ${secret}` })),
        scheme,
      ).not.toBeNull();
    }
    const twice = new Headers();
    twice.append('authorization', `Bearer ${secret}`);
    twice.append('authorization', `Bearer ${secret}`);
    expect(
      await auth.authenticate(new Request('http://localhost/api/v1/me', { headers: twice })),
    ).toBeNull();
    const mixed = new Headers();
    mixed.append('authorization', `Bearer ${generateServiceToken().secret}`);
    mixed.append('authorization', `Bearer ${secret}`);
    expect(
      await auth.authenticate(new Request('http://localhost/api/v1/me', { headers: mixed })),
    ).toBeNull();
    // (A header value arrives trimmed at both ends: the platform removes that whitespace before the code sees it.)
    for (const value of [`Bearer  ${secret}`, `Bearer\t${secret}`, `Bearer ${secret}, x`]) {
      expect(
        await auth.authenticate(request({ authorization: value })),
        JSON.stringify(value),
      ).toBeNull();
    }
  });

  it('a malformed value never reaches the database', async () => {
    const touched: string[] = [];
    const orm = new Proxy({} as Orm, {
      get(_target, property) {
        touched.push(String(property));
        throw new Error('the database was used');
      },
    });
    const auth = createServiceTokenAuth({ orm });

    for (const value of [
      undefined,
      'Bearer',
      'Bearer x',
      `Bearer ${generateToken()}`,
      'Basic abc',
      'trch_x',
    ]) {
      const req = value === undefined ? request() : request({ authorization: value });
      expect(await auth.authenticate(req), String(value)).toBeNull();
    }
    expect(touched).toEqual([]);
  });

  it('last_used_at moves once in a minute, not on every call, and never goes backwards', async () => {
    const { db, tokenId, secret } = await setup();
    const clock = { at: new Date('2030-01-01T10:00:00.000Z') };
    const auth = createServiceTokenAuth({ orm: db.orm, now: () => new Date(clock.at) });
    const lastUsed = async () => {
      const [row] = await db.orm.select().from(serviceToken).where(eq(serviceToken.id, tokenId));
      return row?.lastUsedAt?.toISOString() ?? null;
    };
    expect(await lastUsed()).toBeNull();

    await auth.authenticate(bearer(secret));
    expect(await lastUsed()).toBe('2030-01-01T10:00:00.000Z');

    clock.at = new Date('2030-01-01T10:00:30.000Z');
    await auth.authenticate(bearer(secret));
    expect(await lastUsed()).toBe('2030-01-01T10:00:00.000Z');

    clock.at = new Date('2030-01-01T10:01:01.000Z');
    await auth.authenticate(bearer(secret));
    expect(await lastUsed()).toBe('2030-01-01T10:01:01.000Z');

    // A clock that went back (a restart, a skewed second process) does not move it back.
    clock.at = new Date('2029-12-31T09:00:00.000Z');
    expect(await auth.authenticate(bearer(secret))).not.toBeNull();
    expect(await lastUsed()).toBe('2030-01-01T10:01:01.000Z');
  });

  it('a failed attempt stamps nothing', async () => {
    const { db, tokenId, owner, accountId, secret } = await setup();
    const auth = createServiceTokenAuth({ orm: db.orm });
    successOf(await deactivateServiceAccount(db.orm, owner, accountId));

    expect(await auth.authenticate(bearer(secret))).toBeNull();

    const [row] = await db.orm.select().from(serviceToken).where(eq(serviceToken.id, tokenId));
    expect(row?.lastUsedAt).toBeNull();
  });

  it('a token whose account lost every team authenticates but holds no team', async () => {
    const { db, auth, secret, accountId, owner } = await setup();
    successOf(await setServiceAccountTeams(db.orm, owner, accountId, []));
    expect(
      await db.orm.select().from(teamMember).where(eq(teamMember.memberId, accountId)),
    ).toEqual([]);

    const caller = await auth.authenticate(bearer(secret));

    expect(caller).not.toBeNull();
    expect([...(caller?.actor.teamIds ?? [])]).toEqual([]);
  });

  it('a token of another workspace authenticates only into its own workspace', async () => {
    const { db, f, auth, secret } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const foreign = await makeServiceToken(db, other);

    const mine = await auth.authenticate(bearer(secret));
    const theirs = await auth.authenticate(bearer(foreign.secret));

    expect(mine?.actor.workspaceId).toBe(f.workspaceId);
    expect(theirs?.actor.workspaceId).toBe(other.workspaceId);
    expect(theirs?.actor.memberId).toBe(foreign.accountId);
  });
});
