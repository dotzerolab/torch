import { randomBytes, randomUUID } from 'node:crypto';
import { auditLog, mcpGrant, member, memberToken, oauthCode } from '@torch/shared/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashToken } from '../auth/tokens.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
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
    '[oauth/token.test] SKIPPED the token endpoint tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const CALLBACK = 'https://client.example.test/callback';
const DAY = 86_400_000;
// biome-ignore lint/suspicious/noExplicitAny: an answer is JSON that the tests read field by field
type Answer = Omit<Response, 'json'> & { json(): Promise<any> };

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!databaseUrl)('POST /oauth/token', () => {
  const getDb = useSharedDatabase();

  async function setup(opts: TestOptions = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createOAuthTestApp(db, opts);
    const clientId = t.dcr();
    const auth = createMemberTokenAuth({ orm: db.orm, now: t.now, offered: opts.offered });
    const bearer = (secret: string) =>
      auth.authenticate(
        new Request('http://app.example.test/mcp', {
          headers: { authorization: `Bearer ${secret}` },
        }),
      );

    /** A code as the consent step leaves it: only the hash is stored. */
    async function makeCode(
      o: {
        memberId?: string;
        clientId?: string;
        redirectUri?: string;
        scopes?: ('read' | 'write' | 'handoffs' | 'admin')[];
        expiresInMs?: number;
        resource?: string;
        clientKind?: 'cimd' | 'dcr';
      } = {},
    ) {
      const pkce = pkcePair();
      const made = generateSecret('code');
      await db.orm.insert(oauthCode).values({
        codeHash: made.hash,
        workspaceId: f.workspaceId,
        memberId: o.memberId ?? f.members.member.id,
        clientId: o.clientId ?? clientId,
        clientKind: o.clientKind ?? 'dcr',
        clientName: 'Example client',
        redirectUri: o.redirectUri ?? CALLBACK,
        codeChallenge: pkce.challenge,
        scopes: o.scopes ?? ['read', 'write', 'handoffs'],
        resource: o.resource ?? t.urls.resource,
        createdAt: t.now(),
        expiresAt: new Date(t.clock.at + (o.expiresInMs ?? 60_000)),
      });
      return { code: made.secret, hash: made.hash, verifier: pkce.verifier };
    }
    const token = (
      form: Record<string, string | string[]>,
      o: { headers?: Record<string, string>; ip?: string } = {},
    ) => t.post('/oauth/token', { form, origin: null, ...o }) as Promise<Answer>;
    const exchange = (
      c: { code: string; verifier: string },
      extra: Record<string, string> = {},
      o: { headers?: Record<string, string>; ip?: string } = {},
    ) =>
      token(
        {
          grant_type: 'authorization_code',
          code: c.code,
          redirect_uri: CALLBACK,
          code_verifier: c.verifier,
          client_id: clientId,
          ...extra,
        },
        o,
      );
    const refresh = (refreshToken: string, extra: Record<string, string> = {}) =>
      token({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        ...extra,
      });
    /** A connection by the book: a code, its exchange, the tokens. */
    async function connect(o: Parameters<typeof makeCode>[0] = {}) {
      const c = await makeCode(o);
      const res = await exchange(c);
      const body = (await res.json()) as {
        access_token: string;
        refresh_token: string;
        scope: string;
        expires_in: number;
      };
      if (res.status !== 200)
        throw new Error(`exchange answered ${res.status}: ${JSON.stringify(body)}`);
      const [grant] = await db.orm
        .select()
        .from(mcpGrant)
        .where(eq(mcpGrant.workspaceId, f.workspaceId));
      return { ...body, code: c, grantId: grant?.id as string };
    }
    const grants = () =>
      db.orm.select().from(mcpGrant).where(eq(mcpGrant.workspaceId, f.workspaceId));
    const tokensOf = (grantId: string) =>
      db.orm.select().from(memberToken).where(eq(memberToken.grantId, grantId));
    const audit = () =>
      db.orm.select().from(auditLog).where(eq(auditLog.workspaceId, f.workspaceId));

    return {
      db,
      f,
      t,
      clientId,
      auth,
      bearer,
      makeCode,
      token,
      exchange,
      refresh,
      connect,
      grants,
      tokensOf,
      audit,
    };
  }

  describe('the code exchange', () => {
    it('returns tokens that authenticate, with the connection behind them', async () => {
      const s = await setup();
      const c = await s.makeCode();
      const res = await s.exchange(c);
      const body = (await res.json()) as Record<string, unknown>;

      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read write handoffs',
      });
      expect(body.access_token).toMatch(/^trcha_[A-Za-z0-9_-]{43}$/);
      expect(body.refresh_token).toMatch(
        /^trchr_[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/,
      );

      const caller = await s.bearer(body.access_token as string);
      expect(caller).toMatchObject({
        kind: 'oauth',
        scopes: ['read', 'write', 'handoffs'],
        clientName: 'Example client',
      });
      expect(caller?.actor.memberId).toBe(s.f.members.member.id);

      const [grant] = await s.grants();
      expect(grant).toMatchObject({
        memberId: s.f.members.member.id,
        clientId: s.clientId,
        clientKind: 'dcr',
        clientName: 'Example client',
        redirectHost: 'client.example.test',
        scopes: ['read', 'write', 'handoffs'],
        revokedAt: null,
        refreshHash: hashToken(body.refresh_token as string),
        previousRefreshHash: null,
      });
      expect(grant?.expiresAt.getTime()).toBe(s.t.clock.at + 365 * DAY);
      expect(grant?.refreshExpiresAt?.getTime()).toBe(s.t.clock.at + 30 * DAY);

      const rows = await s.tokensOf(grant?.id as string);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: 'oauth',
        tokenHash: hashToken(body.access_token as string),
        scopes: ['read', 'write', 'handoffs'],
      });
      expect(rows[0]?.expiresAt.getTime()).toBe(s.t.clock.at + 3_600_000);
      // Only hashes are stored, in every table.
      const stored = JSON.stringify([grant, rows, await s.db.orm.select().from(oauthCode)]);
      for (const secret of [body.access_token, body.refresh_token, c.code, c.verifier]) {
        expect(stored).not.toContain(secret);
      }

      const [used] = await s.db.orm.select().from(oauthCode).where(eq(oauthCode.codeHash, c.hash));
      expect(used?.usedAt).toBeInstanceOf(Date);
      expect(used?.grantId).toBe(grant?.id);
    });

    it('audits the connection with the kind and scopes, and nothing free-form', async () => {
      const s = await setup();
      await s.connect();
      const rows = (await s.audit()).filter((row) => row.action === 'mcp_grant.created');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorMemberId: s.f.members.member.id,
        targetType: 'mcp_grant',
        metadata: { clientKind: 'dcr', scopes: 'read write handoffs' },
      });
    });

    it('every answer says no-store and no-cache, an error too', async () => {
      const s = await setup();
      const ok = await s.exchange(await s.makeCode());
      const bad = await s.exchange({ code: 'nope', verifier: 'x' });
      const unauth = await s.token({ grant_type: 'authorization_code', client_id: 'dcr_garbage' });
      for (const res of [ok, bad, unauth]) {
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('pragma')).toBe('no-cache');
        expect(res.headers.get('content-type')).toMatch(/application\/json/);
      }
    });

    it('a wrong verifier, another redirect, another client, an expired or unknown code -> invalid_grant', async () => {
      const s = await setup();
      const other = s.t.dcr({ name: 'Another client' });
      const cases: Array<[string, () => Promise<Answer>]> = [
        [
          'wrong verifier',
          async () => s.exchange({ ...(await s.makeCode()), verifier: pkcePair().verifier }),
        ],
        ['short verifier', async () => s.exchange({ ...(await s.makeCode()), verifier: 'short' })],
        [
          'another redirect',
          async () => s.exchange(await s.makeCode(), { redirect_uri: `${CALLBACK}/x` }),
        ],
        ['another client', async () => s.exchange(await s.makeCode(), { client_id: other })],
        [
          'expired',
          async () => {
            const c = await s.makeCode({ expiresInMs: 1000 });
            s.t.clock.at += 2000;
            return s.exchange(c);
          },
        ],
        [
          'unknown code',
          async () =>
            s.exchange({ code: generateSecret('code').secret, verifier: pkcePair().verifier }),
        ],
        [
          'not a code',
          async () =>
            s.exchange({
              code: issueRefreshToken(s.t.key, randomUUID()).secret,
              verifier: pkcePair().verifier,
            }),
        ],
      ];
      for (const [name, run] of cases) {
        const res = await run();
        expect(res.status, name).toBe(400);
        expect((await res.json()).error, name).toBe('invalid_grant');
      }
      expect(await s.grants()).toEqual([]);
    });

    it('a request that lacks a field is invalid_request', async () => {
      const s = await setup();
      const c = await s.makeCode();
      const full = {
        grant_type: 'authorization_code',
        code: c.code,
        redirect_uri: CALLBACK,
        code_verifier: c.verifier,
        client_id: s.clientId,
      };
      for (const missing of ['code', 'redirect_uri', 'code_verifier']) {
        const form: Record<string, string> = { ...full };
        delete form[missing];
        const res = await s.token(form);
        expect(res.status, missing).toBe(400);
        expect((await res.json()).error, missing).toBe('invalid_request');
      }
      // Nothing was consumed by the refusals.
      expect((await s.exchange(c)).status).toBe(200);
    });

    it('a request that sends a field twice is invalid_request', async () => {
      const s = await setup();
      const c = await s.makeCode();
      const res = await s.token({
        grant_type: 'authorization_code',
        code: [c.code, c.code],
        redirect_uri: CALLBACK,
        code_verifier: c.verifier,
        client_id: s.clientId,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_request');
    });

    it('resource: absent or the resource is fine (a trailing slash too), another is invalid_target', async () => {
      const s = await setup();
      expect((await s.exchange(await s.makeCode(), { resource: s.t.urls.resource })).status).toBe(
        200,
      );
      expect(
        (await s.exchange(await s.makeCode(), { resource: `${s.t.urls.resource}/` })).status,
      ).toBe(200);
      const bad = await s.exchange(await s.makeCode(), {
        resource: 'https://other.example.test/mcp',
      });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toBe('invalid_target');
    });

    it('a code replay is invalid_grant and revokes the connection made with it, and its tokens', async () => {
      const s = await setup();
      const first = await s.connect();
      expect(await s.bearer(first.access_token)).not.toBeNull();

      const again = await s.exchange(first.code);
      expect(again.status).toBe(400);
      expect((await again.json()).error).toBe('invalid_grant');

      expect(await s.bearer(first.access_token)).toBeNull();
      const [grant] = await s.grants();
      expect(grant?.revokedAt).toBeInstanceOf(Date);
      expect((await s.tokensOf(first.grantId)).every((row) => row.revokedAt !== null)).toBe(true);
      // The refresh token of the revoked connection is dead too.
      const res = await s.refresh(first.refresh_token);
      expect((await res.json()).error).toBe('invalid_grant');
      const revoked = (await s.audit()).filter((row) => row.action === 'mcp_grant.revoked');
      expect(revoked).toHaveLength(1);
      expect(revoked[0]?.metadata).toMatchObject({ reason: 'code_replay' });
    });

    it("a replay takes the person's row before it revokes: it waits behind a holder of that row", async () => {
      // Deactivation updates tokens, then grants; revoking in the other order without the person's row can deadlock.
      const s = await setup();
      const first = await s.connect();
      let revokedWhileHeld: Date | null | undefined;
      const res = await whileHolding(
        s.db,
        { workspaceId: s.f.workspaceId, memberId: s.f.members.member.id },
        async () => {},
        () => s.exchange(first.code),
        async () => {
          revokedWhileHeld = (await s.grants())[0]?.revokedAt;
        },
      );
      expect(revokedWhileHeld).toBeNull();
      expect((await res.json()).error).toBe('invalid_grant');
      expect((await s.grants())[0]?.revokedAt).toBeInstanceOf(Date);
    });

    it('a replay by someone who is not the client revokes nothing', async () => {
      const s = await setup();
      const first = await s.connect();
      const other = s.t.dcr({ name: 'Another client' });
      const res = await s.exchange(first.code, { client_id: other });
      expect((await res.json()).error).toBe('invalid_grant');
      expect(await s.bearer(first.access_token)).not.toBeNull();
    });

    it('two concurrent exchanges of one code make one connection, and the second revokes it', async () => {
      const s = await setup();
      const c = await s.makeCode();
      const results = await Promise.all(Array.from({ length: 4 }, () => s.exchange(c)));
      const bodies = await Promise.all(results.map((res) => res.json()));

      expect(results.filter((res) => res.status === 200)).toHaveLength(1);
      expect(bodies.filter((body) => body.error === 'invalid_grant')).toHaveLength(3);
      const made = await s.grants();
      expect(made).toHaveLength(1);
      expect(made[0]?.revokedAt).toBeInstanceOf(Date);
      const winner = bodies.find((body) => body.access_token);
      expect(await s.bearer(winner?.access_token as string)).toBeNull();
      expect(
        await s.db.orm
          .select()
          .from(memberToken)
          .where(and(eq(memberToken.workspaceId, s.f.workspaceId), isNull(memberToken.revokedAt))),
      ).toEqual([]);
    });

    it("exchanges queued behind the person's row make one connection, whichever gets the lock first", async () => {
      const s = await setup();
      const c = await s.makeCode();
      // Both read the code as unused before either has the lock: the conditional update is what decides.
      const results = await whileHolding(
        s.db,
        { workspaceId: s.f.workspaceId, memberId: s.f.members.member.id },
        async () => {},
        () => Promise.all([s.exchange(c), s.exchange(c)]),
      );
      expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
      const made = await s.grants();
      expect(made).toHaveLength(1);
      expect(made[0]?.revokedAt).toBeInstanceOf(Date);
    });

    it('an exchange queued behind a deactivation is refused, and nothing is made', async () => {
      const s = await setup();
      const c = await s.makeCode();
      const res = await whileHolding(
        s.db,
        { workspaceId: s.f.workspaceId, memberId: s.f.members.member.id },
        async (tx) => {
          await tx
            .update(member)
            .set({ deactivatedAt: new Date() })
            .where(
              and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.member.id)),
            );
        },
        () => s.exchange(c),
      );
      expect(res.status).toBe(400);
      expect(await s.grants()).toEqual([]);
    });

    it('an exchange queued behind a demotion is capped by the new role', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const c = await s.makeCode({ memberId: s.f.members.admin.id, scopes: ['read', 'admin'] });
      const res = await whileHolding(
        s.db,
        { workspaceId: s.f.workspaceId, memberId: s.f.members.admin.id },
        async (tx) => {
          await tx
            .update(member)
            .set({ role: 'member' })
            .where(
              and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.admin.id)),
            );
        },
        () => s.exchange(c),
      );
      expect((await res.json()).scope).toBe('read');
    });

    it('a deactivated member cannot exchange a code issued before', async () => {
      const s = await setup();
      const c = await s.makeCode();
      await s.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.member.id)));
      const res = await s.exchange(c);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_grant');
      expect(await s.grants()).toEqual([]);
    });

    it('an exchange racing a deactivation ends refused or revoked', async () => {
      const s = await setup();
      const { setMemberActive } = await import('../members/service.ts');
      const { actorOf } = await import('../test/admin-helpers.ts');
      const owner = await actorOf(s.db, s.f.workspaceId, s.f.members.owner.id);
      for (let round = 0; round < 4; round++) {
        const c = await s.makeCode();
        const [res] = await Promise.all([
          s.exchange(c),
          setMemberActive(s.db.orm, owner, s.f.members.member.id, false),
        ]);
        const body = await res.json();
        if (res.status === 200) expect(await s.bearer(body.access_token as string)).toBeNull();
        else expect(body.error).toBe('invalid_grant');
        await setMemberActive(s.db.orm, owner, s.f.members.member.id, true);
        // Whatever the order, nothing of the person is live after the deactivation.
        expect(
          await s.db.orm
            .select()
            .from(mcpGrant)
            .where(and(eq(mcpGrant.workspaceId, s.f.workspaceId), isNull(mcpGrant.revokedAt))),
        ).toEqual([]);
      }
    });

    it('the scopes are capped again by the role at exchange time', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const c = await s.makeCode({ memberId: s.f.members.admin.id, scopes: ['read', 'admin'] });
      await s.db.orm
        .update(member)
        .set({ role: 'member' })
        .where(and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.admin.id)));
      const res = await s.exchange(c);
      expect(res.status).toBe(200);
      expect((await res.json()).scope).toBe('read');
      const [grant] = await s.grants();
      expect(grant?.scopes).toEqual(['read']);
    });

    it('a code whose scopes the role no longer holds at all -> invalid_grant', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const c = await s.makeCode({ scopes: ['admin'] });
      const res = await s.exchange(c);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_grant');
      expect(await s.grants()).toEqual([]);
    });

    it('a loopback redirect is compared as it was presented, port included', async () => {
      const s = await setup();
      const local = s.t.dcr({ redirectUris: ['http://127.0.0.1/cb'] });
      const stored = 'http://127.0.0.1:53211/cb';
      const c = await s.makeCode({ clientId: local, redirectUri: stored });
      const wrong = await s.exchange(c, {
        client_id: local,
        redirect_uri: 'http://127.0.0.1:53212/cb',
      });
      expect((await wrong.json()).error).toBe('invalid_grant');
      expect((await s.exchange(c, { client_id: local, redirect_uri: stored })).status).toBe(200);
      const [grant] = await s.grants();
      expect(grant?.redirectHost).toBe('127.0.0.1');
    });
  });

  describe('refresh tokens', () => {
    it('rotates: a new pair, the old refresh token then revokes everything', async () => {
      const s = await setup();
      const first = await s.connect();
      s.t.clock.at += 10 * DAY;

      const res = await s.refresh(first.refresh_token);
      const body = (await res.json()) as {
        access_token: string;
        refresh_token: string;
        scope: string;
      };
      expect(res.status).toBe(200);
      expect(body.refresh_token).toMatch(/^trchr_/);
      expect(body.refresh_token).not.toBe(first.refresh_token);
      expect(body.access_token).not.toBe(first.access_token);
      expect(body.scope).toBe('read write handoffs');
      const [grant] = await s.grants();
      expect(grant).toMatchObject({
        refreshHash: hashToken(body.refresh_token),
        previousRefreshHash: hashToken(first.refresh_token),
      });
      expect(grant?.refreshExpiresAt?.getTime()).toBe(s.t.clock.at + 30 * DAY);
      expect(await s.bearer(body.access_token)).not.toBeNull();

      // The new refresh token keeps rotating.
      const again = await s.refresh(body.refresh_token);
      expect(again.status).toBe(200);
      const latest = (await again.json()) as { access_token: string; refresh_token: string };

      // The one before the current is used again: the connection and every token under it end.
      const reuse = await s.refresh(body.refresh_token);
      expect(reuse.status).toBe(400);
      expect((await reuse.json()).error).toBe('invalid_grant');
      expect(await s.bearer(body.access_token)).toBeNull();
      expect(await s.bearer(latest.access_token)).toBeNull();
      const [after] = await s.grants();
      expect(after?.revokedAt).toBeInstanceOf(Date);
      const reuseAudit = (await s.audit()).filter(
        (row) => row.action === 'mcp_grant.refresh_reuse_detected',
      );
      expect(reuseAudit).toHaveLength(1);
      expect(reuseAudit[0]).toMatchObject({ targetType: 'mcp_grant', targetId: first.grantId });
      // Not even the newest refresh token works now.
      expect((await (await s.refresh(latest.refresh_token)).json()).error).toBe('invalid_grant');
    });

    it('two concurrent refreshes with the same token: one wins, the other revokes (the strict choice)', async () => {
      const s = await setup();
      const first = await s.connect();
      const [a, b] = await Promise.all([
        s.refresh(first.refresh_token),
        s.refresh(first.refresh_token),
      ]);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([200, 400]);
      const [grant] = await s.grants();
      expect(grant?.revokedAt).toBeInstanceOf(Date);
      const winner = (a.status === 200 ? a : b) as Answer;
      expect(await s.bearer((await winner.json()).access_token as string)).toBeNull();
      expect(
        (await s.audit()).filter((row) => row.action === 'mcp_grant.refresh_reuse_detected'),
      ).toHaveLength(1);
    });

    it('narrows the scope on request and cannot widen it', async () => {
      const s = await setup();
      const first = await s.connect({ scopes: ['read', 'write'] });
      const widen = await s.refresh(first.refresh_token, { scope: 'read write handoffs' });
      expect(widen.status).toBe(400);
      expect((await widen.json()).error).toBe('invalid_scope');
      const unknown = await s.refresh(first.refresh_token, { scope: 'admin' });
      expect((await unknown.json()).error).toBe('invalid_scope');

      const narrowed = await s.refresh(first.refresh_token, { scope: 'read' });
      const body = (await narrowed.json()) as { scope: string; access_token: string };
      expect(narrowed.status).toBe(200);
      expect(body.scope).toBe('read');
      expect((await s.bearer(body.access_token))?.scopes).toEqual(['read']);
      // The connection itself keeps what it was granted: a later refresh may ask for the rest.
      const [grant] = await s.grants();
      expect(grant?.scopes).toEqual(['read', 'write']);
    });

    it('a refresh by another client is invalid_grant, and the token is still good for its own client', async () => {
      const s = await setup();
      const first = await s.connect();
      const other = s.t.dcr({ name: 'Another client' });
      const res = await s.refresh(first.refresh_token, { client_id: other });
      expect((await res.json()).error).toBe('invalid_grant');
      expect((await s.refresh(first.refresh_token)).status).toBe(200);
    });

    it('past the 30 days of the refresh token, or the 365 days of the connection -> invalid_grant', async () => {
      const s = await setup();
      const first = await s.connect();
      s.t.clock.at += 30 * DAY + 1000;
      const late = await s.refresh(first.refresh_token);
      expect(late.status).toBe(400);
      expect((await late.json()).error).toBe('invalid_grant');

      const t2 = await setup();
      const second = await t2.connect();
      // Refresh every 20 days: the refresh token never lapses, the connection ends at 365 days.
      let current = second.refresh_token;
      for (let n = 0; n < 18; n++) {
        t2.t.clock.at += 20 * DAY;
        const res = await t2.refresh(current);
        if (res.status !== 200) break;
        current = (await res.json()).refresh_token as string;
      }
      const [grant] = await t2.grants();
      // The refresh credential never promises more than the connection has left.
      expect(grant?.refreshExpiresAt?.getTime() ?? 0).toBeLessThanOrEqual(
        grant?.expiresAt.getTime() ?? 0,
      );
      t2.t.clock.at = (grant?.expiresAt.getTime() ?? 0) + 1000;
      const past = await t2.refresh(current);
      expect(past.status).toBe(400);
      expect((await past.json()).error).toBe('invalid_grant');
    });

    it('an access token never outlives its connection', async () => {
      const s = await setup();
      const first = await s.connect();
      const [grant] = await s.grants();
      await s.db.orm
        .update(mcpGrant)
        .set({ expiresAt: new Date(s.t.clock.at + 600_000) })
        .where(eq(mcpGrant.id, grant?.id as string));
      const res = await s.refresh(first.refresh_token);
      const body = await res.json();
      expect(body.expires_in).toBe(600);
      const made = (await s.tokensOf(first.grantId)).find(
        (row) => row.tokenHash === hashToken(body.access_token as string),
      );
      expect(made?.expiresAt.getTime()).toBe(s.t.clock.at + 600_000);
    });

    it('a refresh queued behind a demotion is capped by the new role', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const first = await s.connect({ memberId: s.f.members.admin.id, scopes: ['read', 'admin'] });
      const res = await whileHolding(
        s.db,
        { workspaceId: s.f.workspaceId, memberId: s.f.members.admin.id },
        async (tx) => {
          await tx
            .update(member)
            .set({ role: 'member' })
            .where(
              and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.admin.id)),
            );
        },
        () => s.refresh(first.refresh_token),
      );
      expect((await res.json()).scope).toBe('read');
    });

    it('a refresh queued behind a deactivation is refused', async () => {
      const s = await setup();
      const first = await s.connect();
      const res = await whileHolding(
        s.db,
        { workspaceId: s.f.workspaceId, memberId: s.f.members.member.id },
        async (tx) => {
          await tx
            .update(member)
            .set({ deactivatedAt: new Date() })
            .where(
              and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.member.id)),
            );
        },
        () => s.refresh(first.refresh_token),
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_grant');
    });

    it('a deactivated member cannot refresh', async () => {
      const s = await setup();
      const first = await s.connect();
      await s.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.member.id)));
      const res = await s.refresh(first.refresh_token);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_grant');
    });

    it('a token that is not a refresh token, or unknown, is invalid_grant; a missing one invalid_request', async () => {
      const s = await setup();
      const first = await s.connect();
      for (const value of [
        first.access_token,
        issueRefreshToken(s.t.key, randomUUID()).secret,
        'x',
      ]) {
        const res = await s.refresh(value);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('invalid_grant');
      }
      const missing = await s.token({ grant_type: 'refresh_token', client_id: s.clientId });
      expect((await missing.json()).error).toBe('invalid_request');
      // None of that touched the connection.
      expect((await s.refresh(first.refresh_token)).status).toBe(200);
    });

    it('a demotion between two refreshes caps what the new access token may do', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const first = await s.connect({ memberId: s.f.members.admin.id, scopes: ['read', 'admin'] });
      await s.db.orm
        .update(member)
        .set({ role: 'member' })
        .where(and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.admin.id)));
      const res = await s.refresh(first.refresh_token);
      const body = await res.json();
      expect(body.scope).toBe('read');
      expect((await s.bearer(body.access_token as string))?.scopes).toEqual(['read']);
    });
  });

  describe('a refresh token of any age names its connection', () => {
    it('an old token revokes the connection, however many rotations back it is', async () => {
      const s = await setup();
      const first = await s.connect();
      // A thief copies the first refresh token and the real client keeps going: three rotations later it is presented.
      let current = first.refresh_token;
      const seen: string[] = [current];
      for (let n = 0; n < 3; n++) {
        const res = await s.refresh(current);
        expect(res.status).toBe(200);
        current = (await res.json()).refresh_token as string;
        seen.push(current);
      }
      expect((await s.grants())[0]?.revokedAt).toBeNull();

      const res = await s.refresh(first.refresh_token);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_grant');
      expect((await s.grants())[0]?.revokedAt).toBeInstanceOf(Date);
      expect((await s.tokensOf(first.grantId)).every((row) => row.revokedAt !== null)).toBe(true);
      const audit = (await s.audit()).filter(
        (row) => row.action === 'mcp_grant.refresh_reuse_detected',
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ targetId: first.grantId });
      // The current token of the revoked connection is refused too, and a second reuse writes no second row.
      expect((await s.refresh(current)).status).toBe(400);
      await s.refresh(seen[1] as string);
      expect(
        (await s.audit()).filter((row) => row.action === 'mcp_grant.refresh_reuse_detected'),
      ).toHaveLength(1);
    });

    it('a thief who refreshes twice at once is caught when the real client comes back', async () => {
      const s = await setup();
      const first = await s.connect();
      // The real client refreshes once; the thief, holding the first token, is turned away and tries the second.
      const real = await s.refresh(first.refresh_token);
      const realToken = (await real.json()).refresh_token as string;
      // Whoever holds the newest token refreshes twice in a row (the thief that stole it).
      const t1 = (await (await s.refresh(realToken)).json()).refresh_token as string;
      expect((await s.refresh(t1)).status).toBe(200);
      // The real client now presents the token it still has: two rotations back.
      expect((await s.refresh(realToken)).status).toBe(400);
      expect((await s.grants())[0]?.revokedAt).toBeInstanceOf(Date);
    });

    it('a forged token never revokes anything: wrong mac, another key, another grant id, a made-up id', async () => {
      const s = await setup();
      const first = await s.connect();
      const stranger = new Uint8Array(randomBytes(48));
      const [body = '', gid = '', mac = ''] = first.refresh_token.split('.');
      // Changes the first character: the last one of a 22-character value has bits that carry nothing.
      const flip = (value: string) => `${value.startsWith('A') ? 'B' : 'A'}${value.slice(1)}`;
      const otherGrant = issueRefreshToken(s.t.key, randomUUID()).secret.split('.')[1] ?? '';
      const forged = [
        `${body}.${gid}.${flip(mac)}`,
        `${flip(body)}.${gid}.${mac}`,
        `${body}.${otherGrant}.${mac}`,
        issueRefreshToken(stranger, first.grantId).secret,
        issueRefreshToken(s.t.key, randomUUID()).secret,
      ];
      for (const token of forged) {
        const res = await s.refresh(token);
        expect(res.status, token).toBe(400);
        expect((await res.json()).error, token).toBe('invalid_grant');
      }
      expect((await s.grants())[0]?.revokedAt).toBeNull();
      expect(
        (await s.audit()).filter((row) => row.action === 'mcp_grant.refresh_reuse_detected'),
      ).toEqual([]);
      // The real token still works.
      expect((await s.refresh(first.refresh_token)).status).toBe(200);
    });

    it('after the signing key changed, the current token still works and the previous one still revokes', async () => {
      const cimdClient = {
        clientId: 'https://client.example.test/metadata.json',
        kind: 'cimd' as const,
        name: 'Example client',
        redirectUris: [CALLBACK],
        authMethod: 'none' as const,
      };
      const cimd = async () => cimdClient;
      const before = await setup({ cimd });
      const make = async () => {
        const c = await before.makeCode({ clientId: cimdClient.clientId, clientKind: 'cimd' });
        const res = await before.exchange(c, { client_id: cimdClient.clientId });
        return (await res.json()) as { refresh_token: string };
      };
      const first = await make();
      const second = (await (
        await before.refresh(first.refresh_token, { client_id: cimdClient.clientId })
      ).json()) as {
        refresh_token: string;
      };

      // The operator rotates OAUTH_SIGNING_KEY: a second app over the same database, a new key.
      const after = createOAuthTestApp(before.db, {
        cimd,
        config: { signingKey: new Uint8Array(randomBytes(48)) },
      });
      const call = (token: string) =>
        after.post('/oauth/token', {
          origin: null,
          form: {
            grant_type: 'refresh_token',
            refresh_token: token,
            client_id: cimdClient.clientId,
          },
        });
      // The current token cannot be checked by MAC any more, and works all the same (its hash is the current one).
      const current = await call(second.refresh_token);
      expect(current.status).toBe(200);
      // A token made before the rotation and now a generation old is found by its hash and ends the connection.
      const reused = await call(second.refresh_token);
      expect(reused.status).toBe(400);
      expect((await before.grants())[0]?.revokedAt).toBeInstanceOf(Date);
    });
  });

  describe('client authentication', () => {
    it('a confidential client without its secret -> 401 invalid_client', async () => {
      const s = await setup();
      const clientId = s.t.dcr({ authMethod: 'client_secret_basic' });
      const c = await s.makeCode({ clientId });
      const res = await s.exchange(c, { client_id: clientId });
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe('invalid_client');
      expect(res.headers.get('www-authenticate')).toMatch(/^Basic/);
      // The refusal consumed nothing.
      const secret = clientSecretFor(s.t.key, clientId);
      const ok = await s.exchange(c, { client_id: clientId, client_secret: secret });
      expect(ok.status).toBe(200);
    });

    it('accepts the secret in the body (client_secret_post) or in a Basic header', async () => {
      const s = await setup();
      for (const authMethod of ['client_secret_post', 'client_secret_basic'] as const) {
        const clientId = s.t.dcr({ authMethod });
        const secret = clientSecretFor(s.t.key, clientId);
        const viaBody = await s.exchange(await s.makeCode({ clientId }), {
          client_id: clientId,
          client_secret: secret,
        });
        expect(viaBody.status, authMethod).toBe(200);
        const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`;
        const c = await s.makeCode({ clientId });
        const viaHeader = await s.token(
          {
            grant_type: 'authorization_code',
            code: c.code,
            redirect_uri: CALLBACK,
            code_verifier: c.verifier,
          },
          { headers: { authorization: basic } },
        );
        expect(viaHeader.status, authMethod).toBe(200);
      }
    });

    it("a wrong secret, another client's secret, an empty one -> 401", async () => {
      const s = await setup();
      const clientId = s.t.dcr({ authMethod: 'client_secret_post' });
      const other = s.t.dcr({ authMethod: 'client_secret_post', name: 'Other' });
      const c = await s.makeCode({ clientId });
      for (const secret of [
        'wrong',
        '',
        clientSecretFor(s.t.key, other),
        `${clientSecretFor(s.t.key, clientId)}x`,
      ]) {
        const res = await s.exchange(c, { client_id: clientId, client_secret: secret });
        expect(res.status, secret).toBe(401);
        expect((await res.json()).error).toBe('invalid_client');
      }
    });

    it('both a Basic header and body credentials -> invalid_request', async () => {
      const s = await setup();
      const clientId = s.t.dcr({ authMethod: 'client_secret_basic' });
      const secret = clientSecretFor(s.t.key, clientId);
      const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`;
      const c = await s.makeCode({ clientId });
      const res = await s.token(
        {
          grant_type: 'authorization_code',
          code: c.code,
          redirect_uri: CALLBACK,
          code_verifier: c.verifier,
          client_id: clientId,
          client_secret: secret,
        },
        { headers: { authorization: basic } },
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_request');
      // A client_id in the body that differs from the header's is the same mistake.
      const mixed = await s.token(
        {
          grant_type: 'authorization_code',
          code: c.code,
          redirect_uri: CALLBACK,
          code_verifier: c.verifier,
          client_id: s.clientId,
        },
        { headers: { authorization: basic } },
      );
      expect((await mixed.json()).error).toBe('invalid_request');
      // The same client_id in both places is fine.
      const same = await s.token(
        {
          grant_type: 'authorization_code',
          code: c.code,
          redirect_uri: CALLBACK,
          code_verifier: c.verifier,
          client_id: clientId,
        },
        { headers: { authorization: basic } },
      );
      expect(same.status).toBe(200);
    });

    it('a malformed Basic header is invalid_client', async () => {
      const s = await setup();
      for (const authorization of [
        'Basic',
        'Basic !!!',
        `Basic ${Buffer.from('nocolon').toString('base64')}`,
        'Basic %%',
      ]) {
        const res = await s.token(
          { grant_type: 'authorization_code' },
          { headers: { authorization } },
        );
        expect(res.status, authorization).toBe(401);
        expect((await res.json()).error).toBe('invalid_client');
      }
    });

    it('a public client is verified with no secret at all: sending one is invalid_client', async () => {
      const s = await setup();
      const c = await s.makeCode();
      for (const secret of ['anything', '']) {
        const res = await s.exchange(c, { client_secret: secret });
        expect(res.status, JSON.stringify(secret)).toBe(401);
      }
      expect((await s.exchange(c)).status).toBe(200);
    });

    it('an unknown client id, and none at all, are refused without a redirect to anywhere', async () => {
      const s = await setup();
      const unknown = await s.token({ grant_type: 'authorization_code', client_id: 'dcr_garbage' });
      expect(unknown.status).toBe(401);
      expect((await unknown.json()).error).toBe('invalid_client');
      const none = await s.token({ grant_type: 'authorization_code' });
      expect(none.status).toBe(400);
      expect((await none.json()).error).toBe('invalid_request');
    });

    it('a dcr client sealed with another key -> invalid_client', async () => {
      const s = await setup();
      const stranger = createOAuthTestApp(s.db);
      const foreign = stranger.dcr();
      const res = await s.exchange(
        { code: generateSecret('code').secret, verifier: pkcePair().verifier },
        { client_id: foreign },
      );
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe('invalid_client');
    });
  });

  describe('the request itself', () => {
    it('the rate limit runs before the client is resolved: the 61st request a minute is 429 and fetches nothing', async () => {
      const cimd = vi.fn(async () => null);
      const s = await setup({ cimd });
      const form = {
        grant_type: 'authorization_code',
        client_id: 'https://client.example.test/metadata.json',
      };
      for (let n = 0; n < 60; n++) expect((await s.token(form)).status).toBe(401);
      expect(cimd).toHaveBeenCalledTimes(60);
      const limited = await s.token(form);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(limited.headers.get('cache-control')).toBe('no-store');
      expect(cimd).toHaveBeenCalledTimes(60);
      expect((await s.token(form, { ip: '203.0.113.77' })).status).toBe(401);
    });

    it('a body over 8 KiB is 413, a non-form body and an unknown grant type are refused', async () => {
      const s = await setup();
      const big = await s.token({
        grant_type: 'authorization_code',
        client_id: s.clientId,
        pad: 'x'.repeat(9000),
      });
      expect(big.status).toBe(413);
      const json = (await s.t.post('/oauth/token', {
        origin: null,
        raw: {
          body: JSON.stringify({ grant_type: 'authorization_code' }),
          type: 'application/json',
        },
      })) as Answer;
      expect(json.status).toBe(400);
      expect((await json.json()).error).toBe('invalid_request');
      const unsupported = await s.token({ grant_type: 'password', client_id: s.clientId });
      expect(unsupported.status).toBe(400);
      expect((await unsupported.json()).error).toBe('unsupported_grant_type');
      const none = await s.token({ client_id: s.clientId });
      expect((await none.json()).error).toBe('invalid_request');
      const twice = await s.token({
        grant_type: ['authorization_code', 'refresh_token'],
        client_id: s.clientId,
      });
      expect((await twice.json()).error).toBe('invalid_request');
    });

    it('is a 404 when MCP is off or there is no signing key', async () => {
      for (const config of [{ enabled: false }, { signingKey: null }]) {
        const s = await setup({ config });
        expect((await s.token({ grant_type: 'authorization_code' })).status).toBe(404);
      }
    });

    it('CORS: a listed origin may call it, no other origin gets a header, and nothing allows credentials', async () => {
      const s = await setup({ allowedOrigins: ['https://app.client.test'] });
      const preflight = await s.t.call('OPTIONS', '/oauth/token', {
        origin: 'https://app.client.test',
        headers: { 'access-control-request-method': 'POST' },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.client.test');
      expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();

      const listed = await s.t.post('/oauth/token', {
        origin: 'https://app.client.test',
        form: { grant_type: 'authorization_code' },
      });
      expect(listed.headers.get('access-control-allow-origin')).toBe('https://app.client.test');
      const stranger = await s.t.post('/oauth/token', {
        origin: 'https://evil.example.test',
        form: { grant_type: 'authorization_code' },
      });
      expect(stranger.headers.get('access-control-allow-origin')).toBeNull();
      for (const path of ['/oauth/register', '/oauth/token', '/oauth/revoke']) {
        const res = await s.t.call('OPTIONS', path, {
          origin: 'https://app.client.test',
          headers: { 'access-control-request-method': 'POST' },
        });
        expect(res.headers.get('access-control-allow-origin'), path).toBe(
          'https://app.client.test',
        );
        const none = await s.t.call('OPTIONS', path, { origin: 'https://evil.example.test' });
        expect(none.headers.get('access-control-allow-origin'), path).toBeNull();
      }
    });

    it('no log line contains a code, a verifier, a secret or a token', async () => {
      const lines: string[] = [];
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(' '));
        });
      }
      const s = await setup();
      const confidential = s.t.dcr({ authMethod: 'client_secret_post' });
      const secret = clientSecretFor(s.t.key, confidential);
      const first = await s.connect();
      const c = await s.makeCode({ clientId: confidential });
      const viaSecret = await s.exchange(c, { client_id: confidential, client_secret: secret });
      await s.exchange(first.code); // a replay
      await s.exchange(c, { client_id: confidential, client_secret: 'wrong' });
      await s.refresh(first.refresh_token); // reuse of a revoked connection
      await s.refresh('garbage');

      const issued = (await viaSecret.json()) as Record<string, string>;
      const log = lines.join('\n');
      for (const value of [
        first.code.code,
        first.code.verifier,
        first.access_token,
        first.refresh_token,
        c.code,
        c.verifier,
        secret,
        issued.access_token,
        issued.refresh_token,
      ]) {
        expect(log).not.toContain(value as string);
      }
    });
  });
});
