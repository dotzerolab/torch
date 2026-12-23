// The whole authorization flow as one client plays it, with plain requests against the in-process app: register ->
// discover -> authorize with PKCE -> sign in -> consent -> code -> token -> refresh -> revoke. Everything between is
// what the other test files take apart; this one proves the pieces fit.
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { loadBrand } from '@torch/shared/brand';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSession } from '../test/admin-helpers.ts';
import { testBrand } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMemberTokenAuth } from '../tokens/authenticate.ts';
import { createClientMetadataCache, fetchClientMetadata } from './cimd.ts';
import { safeFetchJson } from './safe-fetch.ts';
import {
  cookieFrom,
  createOAuthTestApp,
  type OAuthTestApp,
  pkcePair,
  type TestOptions,
} from './test-app.ts';
import { makeSelfSignedCertificate } from './test-tls.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[oauth/flow.test] SKIPPED the flow test: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const CALLBACK = 'https://client.example.test/callback';
// biome-ignore lint/suspicious/noExplicitAny: an answer is JSON that the tests read field by field
type Json = any;

describe.skipIf(!databaseUrl)('the authorization flow, end to end', () => {
  const getDb = useSharedDatabase();

  /** A client that has a client_id and a redirect address; plays the flow from there. */
  async function playFlow(
    t: OAuthTestApp,
    session: { cookie: string; workspaceId: string },
    client: { clientId: string; redirectUri: string; clientSecret?: string },
  ) {
    const db = getDb();
    const pkce = pkcePair();

    // Discover, as a client does: ask `/mcp` without a token, and follow the challenge to the documents.
    const probe = await t.post('/mcp', {
      origin: null,
      raw: { body: '{}', type: 'application/json' },
    });
    expect(probe.status).toBe(401);
    const challenge = probe.headers.get('www-authenticate') ?? '';
    const documentUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? '';
    expect(documentUrl).toBe(t.urls.protectedResourceMetadata);
    expect(challenge).toContain('scope="read write handoffs"');
    const resourceDoc = (await (await t.get(documentUrl.slice(t.origin.length))).json()) as Json;
    expect(resourceDoc.resource).toBe(t.urls.resource);
    expect(resourceDoc.authorization_servers).toEqual([t.urls.issuer]);
    const issuer = (await (await t.get('/.well-known/oauth-authorization-server')).json()) as Json;
    expect(issuer.authorization_endpoint).toBe(t.urls.authorize);
    expect(issuer.token_endpoint).toBe(t.urls.token);
    expect(issuer.revocation_endpoint).toBe(t.urls.revoke);
    expect(issuer.code_challenge_methods_supported).toEqual(['S256']);

    // Authorize: the person's browser is sent here.
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      scope: 'read handoffs',
      state: 'opaque-state',
      resource: resourceDoc.resource,
    });
    const started = await t.get(`/oauth/authorize?${query}`);
    expect(started.status).toBe(302);
    const requestCookie = cookieFrom(started, 'oauth_req') as string;
    const continuePath = (started.headers.get('location') ?? '').slice(t.origin.length);

    // Signed out: the page says who asks and links to the sign-in with the way back.
    const signedOut = await (await t.get(continuePath, { cookie: requestCookie })).text();
    expect(signedOut).toContain(`/login?next=${encodeURIComponent(continuePath)}`);

    // Signed in (the session is seeded): the consent page.
    const jar = `${requestCookie}; ${session.cookie}`;
    const page = await (await t.get(continuePath, { cookie: jar })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] as string;
    expect(csrf).toBeTruthy();

    // Allow.
    const allowed = await t.post(continuePath, {
      cookie: jar,
      form: { csrf, decision: 'allow', workspace: session.workspaceId },
    });
    expect(allowed.status).toBe(302);
    const back = new URL(allowed.headers.get('location') ?? '');
    expect(`${back.origin}${back.pathname}`).toBe(client.redirectUri);
    expect(back.searchParams.get('state')).toBe('opaque-state');
    expect(back.searchParams.get('iss')).toBe(t.urls.issuer);
    const code = back.searchParams.get('code') as string;
    expect(code).toMatch(/^trchc_/);

    // Token.
    const form = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: client.redirectUri,
      code_verifier: pkce.verifier,
      client_id: client.clientId,
      resource: resourceDoc.resource,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    };
    const tokens = (await (await t.post('/oauth/token', { origin: null, form })).json()) as Json;
    expect(tokens).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'read handoffs',
    });

    const auth = createMemberTokenAuth({ orm: db.orm, now: t.now });
    const caller = (access: string) =>
      auth.authenticate(
        new Request(t.urls.resource, { headers: { authorization: `Bearer ${access}` } }),
      );
    expect((await caller(tokens.access_token))?.scopes).toEqual(['read', 'handoffs']);
    // The endpoint the token is for accepts it, and a revoked one is the challenge again.
    const listTools = (access: string) =>
      t.post('/mcp', {
        origin: null,
        headers: {
          authorization: `Bearer ${access}`,
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        raw: {
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          type: 'application/json',
        },
      });
    expect((await listTools(tokens.access_token)).status).toBe(200);

    // Refresh.
    const refreshForm = (refresh: string) => ({
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    });
    const refreshed = (await (
      await t.post('/oauth/token', { origin: null, form: refreshForm(tokens.refresh_token) })
    ).json()) as Json;
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    expect(await caller(refreshed.access_token)).not.toBeNull();

    // Revoke: the refresh token no longer works, and neither does any access token of the connection.
    const revoked = await t.post('/oauth/revoke', {
      origin: null,
      form: {
        token: refreshed.refresh_token,
        client_id: client.clientId,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      },
    });
    expect(revoked.status).toBe(200);
    const after = await t.post('/oauth/token', {
      origin: null,
      form: refreshForm(refreshed.refresh_token),
    });
    expect(after.status).toBe(400);
    expect(((await after.json()) as Json).error).toBe('invalid_grant');
    expect(await caller(refreshed.access_token)).toBeNull();
    expect(await caller(tokens.access_token)).toBeNull();
    const refused = await listTools(refreshed.access_token);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain('resource_metadata=');
    return { page, tokens };
  }

  async function register(t: OAuthTestApp, body: Record<string, unknown>) {
    const res = await t.post('/oauth/register', {
      origin: null,
      raw: { body: JSON.stringify(body), type: 'application/json' },
    });
    expect(res.status).toBe(201);
    return (await res.json()) as Json;
  }

  async function setup(opts: TestOptions = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createOAuthTestApp(db, opts);
    const opened = await openSession(db.orm, f.workspaceId, f.members.member.id);
    return { db, f, t, session: { cookie: opened.cookie, workspaceId: f.workspaceId } };
  }

  it('the whole flow ends with a refresh token that no longer works after revoke (a registered public client)', async () => {
    const { t, session } = await setup();
    const registered = await register(t, {
      client_name: 'Example client',
      redirect_uris: [CALLBACK],
    });
    const { page } = await playFlow(t, session, {
      clientId: registered.client_id,
      redirectUri: CALLBACK,
    });
    expect(page).toContain('Example client (unverified)');
  });

  it('the same with a registered client that has a secret', async () => {
    const { t, session } = await setup();
    const registered = await register(t, {
      client_name: 'Confidential client',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'client_secret_post',
    });
    expect(registered.client_secret).toBeTruthy();
    await playFlow(t, session, {
      clientId: registered.client_id,
      redirectUri: CALLBACK,
      clientSecret: registered.client_secret,
    });
  });

  it('the same for an app on this computer: a loopback redirect on any port', async () => {
    const { t, session } = await setup();
    const registered = await register(t, {
      client_name: 'Desktop client',
      redirect_uris: ['http://127.0.0.1/cb'],
    });
    const { page } = await playFlow(t, session, {
      clientId: registered.client_id,
      redirectUri: 'http://127.0.0.1:53211/cb',
    });
    expect(page).toContain('an app on this computer');
  });

  describe('a client identified by a metadata document (served by a local https server)', () => {
    const NAME = 'client.example.test';
    const { key, cert } = makeSelfSignedCertificate([NAME]);
    let url = '';
    const server = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          client_id: url,
          client_name: 'Document client',
          redirect_uris: [CALLBACK],
        }),
      );
    });
    beforeAll(async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `https://${NAME}:${(server.address() as AddressInfo).port}/meta.json`;
    });
    afterAll(() => {
      server.closeAllConnections();
      server.close();
    });

    it('the whole flow works, and the consent page shows the client as identified by its host', async () => {
      const lookup: LookupFunction = (_h, _o, cb) =>
        cb(null, [{ address: '127.0.0.1', family: 4 }]);
      const cache = createClientMetadataCache();
      const { t, session } = await setup({
        cimd: (id, deps) =>
          fetchClientMetadata(id, {
            now: deps.now,
            cache,
            // Test code passes the test-only options; the production path forwards only its own two limits.
            fetch: ((u: string, o: { timeoutMs: number; maxBytes: number }) =>
              safeFetchJson(u, {
                ...o,
                allowPrivate: true,
                ca: cert,
                lookup,
              })) as typeof safeFetchJson,
          }),
      });
      const { page } = await playFlow(t, session, { clientId: url, redirectUri: CALLBACK });
      expect(page).toContain('Document client');
      expect(page).not.toContain('(unverified)');
      expect(page).toContain(`Identified by ${NAME}:`);
    });
  });

  it("the consent page shows the second brand's product name and never the default one", async () => {
    const defaultName = loadBrand({}).productName;
    const second = { ...testBrand, productName: 'Second Brand', emailSenderName: 'Second Brand' };
    expect(second.productName).not.toBe(defaultName);
    const { t, session } = await setup({ brand: second });
    const registered = await register(t, {
      client_name: 'Example client',
      redirect_uris: [CALLBACK],
    });
    const { page } = await playFlow(t, session, {
      clientId: registered.client_id,
      redirectUri: CALLBACK,
    });
    expect(page).toContain('wants to use your Second Brand account');
    expect(page).not.toContain(defaultName);
    expect(page).not.toContain(testBrand.productName);
  });
});
