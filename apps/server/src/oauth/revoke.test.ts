import { randomBytes, randomUUID } from 'node:crypto';
import { auditLog, mcpGrant, memberToken, oauthCode } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashToken } from '../auth/tokens.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makePersonalToken } from '../test/member-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMemberTokenAuth } from '../tokens/authenticate.ts';
import { generateSecret } from '../tokens/format.ts';
import { clientSecretFor } from './clients.ts';
import { issueRefreshToken } from './refresh-token.ts';
import { createOAuthTestApp, pkcePair, type TestOptions, whileHolding } from './test-app.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[oauth/revoke.test] SKIPPED the revocation endpoint tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const CALLBACK = 'https://client.example.test/callback';
// biome-ignore lint/suspicious/noExplicitAny: an answer is JSON that the tests read field by field
type Answer = Omit<Response, 'json'> & { json(): Promise<any> };

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!databaseUrl)('POST /oauth/revoke', () => {
  const getDb = useSharedDatabase();

  async function setup(opts: TestOptions = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createOAuthTestApp(db, opts);
    const auth = createMemberTokenAuth({ orm: db.orm, now: t.now });
    const bearer = (secret: string) =>
      auth.authenticate(
        new Request('http://app.example.test/mcp', {
          headers: { authorization: `Bearer ${secret}` },
        }),
      );
    const clientId = t.dcr();

    /** A connection by the book, made through the token endpoint. */
    async function connect(forClient = clientId, memberId = f.members.member.id, secret?: string) {
      const pkce = pkcePair();
      const made = generateSecret('code');
      await db.orm.insert(oauthCode).values({
        codeHash: made.hash,
        workspaceId: f.workspaceId,
        memberId,
        clientId: forClient,
        clientKind: 'dcr',
        clientName: 'Example client',
        redirectUri: CALLBACK,
        codeChallenge: pkce.challenge,
        scopes: ['read', 'write', 'handoffs'],
        resource: t.urls.resource,
        createdAt: t.now(),
        expiresAt: new Date(t.clock.at + 60_000),
      });
      const res = (await t.post('/oauth/token', {
        origin: null,
        form: {
          grant_type: 'authorization_code',
          code: made.secret,
          redirect_uri: CALLBACK,
          code_verifier: pkce.verifier,
          client_id: forClient,
          ...(secret === undefined ? {} : { client_secret: secret }),
        },
      })) as Answer;
      const body = await res.json();
      if (res.status !== 200) throw new Error(`exchange answered ${res.status}`);
      const grants = await db.orm
        .select()
        .from(mcpGrant)
        .where(eq(mcpGrant.workspaceId, f.workspaceId));
      const grant = grants.find((row) => row.refreshHash === hashToken(body.refresh_token));
      return {
        access: body.access_token as string,
        refresh: body.refresh_token as string,
        grantId: grant?.id as string,
      };
    }
    const revoke = (
      form: Record<string, string>,
      o: { headers?: Record<string, string>; ip?: string } = {},
    ) =>
      t.post('/oauth/revoke', {
        origin: null,
        form: { client_id: clientId, ...form },
        ...o,
      }) as Promise<Answer>;
    const grant = async (id: string) =>
      (await db.orm.select().from(mcpGrant).where(eq(mcpGrant.id, id)))[0];
    const audit = () =>
      db.orm.select().from(auditLog).where(eq(auditLog.workspaceId, f.workspaceId));
    return { db, f, t, clientId, bearer, connect, revoke, grant, audit };
  }

  it('revoking a refresh token ends the connection and every token under it', async () => {
    const s = await setup();
    const c = await s.connect();
    expect(await s.bearer(c.access)).not.toBeNull();

    const res = await s.revoke({ token: c.refresh });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await s.bearer(c.access)).toBeNull();
    expect((await s.grant(c.grantId))?.revokedAt).toBeInstanceOf(Date);
    const refreshed = await s.t.post('/oauth/token', {
      origin: null,
      form: { grant_type: 'refresh_token', refresh_token: c.refresh, client_id: s.clientId },
    });
    expect(refreshed.status).toBe(400);
    const rows = (await s.audit()).filter((row) => row.action === 'mcp_grant.revoked');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ targetId: c.grantId, metadata: { reason: 'client_revoked' } });
  });

  it('revoking an access token ends that token only', async () => {
    const s = await setup();
    const c = await s.connect();
    const res = await s.revoke({ token: c.access, token_type_hint: 'access_token' });
    expect(res.status).toBe(200);
    expect(await s.bearer(c.access)).toBeNull();
    expect((await s.grant(c.grantId))?.revokedAt).toBeNull();
    // The connection still refreshes.
    const refreshed = await s.t.post('/oauth/token', {
      origin: null,
      form: { grant_type: 'refresh_token', refresh_token: c.refresh, client_id: s.clientId },
    });
    expect(refreshed.status).toBe(200);
  });

  it('a refresh token of any age revokes its connection; the hint is only a hint', async () => {
    const s = await setup();
    const c = await s.connect();
    for (let n = 0; n < 2; n++) {
      const body = (await (
        await s.t.post('/oauth/token', {
          origin: null,
          form: {
            grant_type: 'refresh_token',
            refresh_token: n === 0 ? c.refresh : 'x',
            client_id: s.clientId,
          },
        })
      ).json()) as { refresh_token?: string };
      if (n === 0) expect(body.refresh_token).toBeTruthy();
    }
    const res = await s.revoke({ token: c.refresh, token_type_hint: 'access_token' });
    expect(res.status).toBe(200);
    expect((await s.grant(c.grantId))?.revokedAt).toBeInstanceOf(Date);
  });

  it("a client cannot revoke another client's token: 200, and it still works", async () => {
    const s = await setup();
    const c = await s.connect();
    const other = s.t.dcr({ name: 'Another client' });
    for (const token of [c.access, c.refresh]) {
      const res = await s.revoke({ token, client_id: other });
      expect(res.status).toBe(200);
    }
    expect(await s.bearer(c.access)).not.toBeNull();
    expect((await s.grant(c.grantId))?.revokedAt).toBeNull();
  });

  it('answers 200 for anything it does not know: garbage, a personal token, a forged or unknown refresh token', async () => {
    const s = await setup();
    const c = await s.connect();
    const personal = await makePersonalToken(s.db, s.f);
    const forged = issueRefreshToken(new Uint8Array(randomBytes(48)), c.grantId).secret;
    for (const token of [
      'garbage',
      '',
      personal.secret,
      forged,
      issueRefreshToken(s.t.key, randomUUID()).secret,
      generateSecret('code').secret,
      'x'.repeat(5000),
    ]) {
      const res = await s.revoke({ token });
      expect(res.status, token.slice(0, 20)).toBe(200);
    }
    // Nothing was touched, the personal token included.
    expect(await s.bearer(c.access)).not.toBeNull();
    expect(await s.bearer(personal.secret)).not.toBeNull();
    expect((await s.grant(c.grantId))?.revokedAt).toBeNull();
  });

  it('a request without a token is invalid_request, and one sent twice too', async () => {
    const s = await setup();
    const none = await s.revoke({});
    expect(none.status).toBe(400);
    expect((await none.json()).error).toBe('invalid_request');
    const twice = (await s.t.post('/oauth/revoke', {
      origin: null,
      form: { client_id: s.clientId, token: ['a', 'b'] },
    })) as Answer;
    expect(twice.status).toBe(400);
  });

  it('authenticates the client like the token endpoint does', async () => {
    const s = await setup();
    const secretClient = s.t.dcr({ authMethod: 'client_secret_post', name: 'Confidential' });
    const c = await s.connect(
      secretClient,
      s.f.members.member.id,
      clientSecretFor(s.t.key, secretClient),
    );
    const noSecret = await s.revoke({ token: c.refresh, client_id: secretClient });
    expect(noSecret.status).toBe(401);
    expect((await noSecret.json()).error).toBe('invalid_client');
    expect((await s.grant(c.grantId))?.revokedAt).toBeNull();
    const wrong = await s.revoke({
      token: c.refresh,
      client_id: secretClient,
      client_secret: 'wrong',
    });
    expect(wrong.status).toBe(401);

    const basic = `Basic ${Buffer.from(`${encodeURIComponent(secretClient)}:${encodeURIComponent(clientSecretFor(s.t.key, secretClient))}`).toString('base64')}`;
    const both = (await s.t.post('/oauth/revoke', {
      origin: null,
      form: {
        token: c.refresh,
        client_id: secretClient,
        client_secret: clientSecretFor(s.t.key, secretClient),
      },
      headers: { authorization: basic },
    })) as Answer;
    expect(both.status).toBe(400);
    expect((await both.json()).error).toBe('invalid_request');

    const ok = (await s.t.post('/oauth/revoke', {
      origin: null,
      form: { token: c.refresh },
      headers: { authorization: basic },
    })) as Answer;
    expect(ok.status).toBe(200);
    expect((await s.grant(c.grantId))?.revokedAt).toBeInstanceOf(Date);
    const unknown = await s.revoke({ token: c.refresh, client_id: 'dcr_garbage' });
    expect(unknown.status).toBe(401);
  });

  it('the rate limit runs before the client is resolved: the 61st request a minute is 429 and fetches nothing', async () => {
    const cimd = vi.fn(async () => null);
    const s = await setup({ cimd });
    const form = { client_id: 'https://client.example.test/metadata.json', token: 'x' };
    for (let n = 0; n < 60; n++)
      expect((await s.t.post('/oauth/revoke', { origin: null, form })).status).toBe(401);
    expect(cimd).toHaveBeenCalledTimes(60);
    const limited = await s.t.post('/oauth/revoke', { origin: null, form });
    expect(limited.status).toBe(429);
    expect(cimd).toHaveBeenCalledTimes(60);
  });

  it("takes the person's row before it revokes: it waits behind a holder of that row", async () => {
    const s = await setup();
    const c = await s.connect();
    let whileHeld: Date | null | undefined;
    const res = await whileHolding(
      s.db,
      { workspaceId: s.f.workspaceId, memberId: s.f.members.member.id },
      async () => {},
      () => s.revoke({ token: c.refresh }),
      async () => {
        whileHeld = (await s.grant(c.grantId))?.revokedAt;
      },
    );
    expect(whileHeld).toBeNull();
    expect(res.status).toBe(200);
    expect((await s.grant(c.grantId))?.revokedAt).toBeInstanceOf(Date);
  });

  it('only answers a form, at most 8 KiB, and is a 404 when MCP is off', async () => {
    const s = await setup();
    const json = await s.t.post('/oauth/revoke', {
      origin: null,
      raw: { body: '{}', type: 'application/json' },
    });
    expect(json.status).toBe(400);
    const big = await s.revoke({ token: 'x', pad: 'y'.repeat(9000) });
    expect(big.status).toBe(413);
    const off = await setup({ config: { enabled: false } });
    expect((await off.revoke({ token: 'x' })).status).toBe(404);
  });

  it('the revoked token is dead for the audit trail too: no secret anywhere in it', async () => {
    const s = await setup();
    const c = await s.connect();
    await s.revoke({ token: c.refresh });
    const text = JSON.stringify(await s.audit());
    for (const secret of [c.access, c.refresh]) expect(text).not.toContain(secret);
    expect(
      (
        await s.db.orm
          .select()
          .from(memberToken)
          .where(and(eq(memberToken.grantId, c.grantId)))
      ).every((row) => row.revokedAt !== null),
    ).toBe(true);
  });
});
