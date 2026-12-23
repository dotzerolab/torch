import { randomBytes } from 'node:crypto';
import { loadBrand } from '@torch/shared/brand';
import { OFFERED_SCOPES } from '@torch/shared/mcp-scopes';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { testBrand } from '../test/auth-app.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import type { McpConfig } from './config.ts';

const APP_URL = 'https://torch.example.test';
const key = new Uint8Array(randomBytes(48));
// biome-ignore lint/suspicious/noExplicitAny: an answer is JSON that the tests read field by field
type Answer = Omit<Response, 'json'> & { json(): Promise<any> };
const on: McpConfig = { enabled: true, signingKey: key, allowedOrigins: [] };

describe('OAuth metadata documents', () => {
  const getDb = useSharedDatabase();

  const build = (opts: { mcp?: McpConfig; brand?: typeof testBrand; appUrl?: string } = {}) =>
    createApp({
      brand: opts.brand ?? loadBrand({}),
      db: getDb(),
      config: { appUrl: opts.appUrl ?? APP_URL, trustProxy: false },
      mcp: opts.mcp ?? on,
    });
  const get = (app: ReturnType<typeof build>, path: string): Promise<Answer> =>
    app.fetch(new Request(`${APP_URL}${path}`));
  const register = (app: ReturnType<typeof build>): Promise<Answer> =>
    app.fetch(
      new Request(`${APP_URL}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Example client',
          redirect_uris: ['https://client.example.test/cb'],
        }),
      }),
      { incoming: { socket: { remoteAddress: '203.0.113.5' } } },
    );

  const PRM = '/.well-known/oauth-protected-resource';
  const PRM_MCP = '/.well-known/oauth-protected-resource/mcp';
  const ASM = '/.well-known/oauth-authorization-server';

  it('both protected-resource paths answer the same document', async () => {
    const app = build();
    const [root, suffixed] = await Promise.all([get(app, PRM), get(app, PRM_MCP)]);
    expect(root.status).toBe(200);
    expect(suffixed.status).toBe(200);
    const document = await root.json();
    expect(await suffixed.json()).toEqual(document);
    expect(document).toEqual({
      resource: `${APP_URL}/mcp`,
      authorization_servers: [APP_URL],
      scopes_supported: [...OFFERED_SCOPES],
      bearer_methods_supported: ['header'],
      resource_name: loadBrand({}).productName,
    });
    expect(document.scopes_supported).toEqual(['read', 'write', 'handoffs']);
  });

  it('the authorization server document advertises S256, iss and CIMD', async () => {
    const res = await get(build(), ASM);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const document = await res.json();
    expect(document).toEqual({
      issuer: APP_URL,
      authorization_endpoint: `${APP_URL}/oauth/authorize`,
      token_endpoint: `${APP_URL}/oauth/token`,
      registration_endpoint: `${APP_URL}/oauth/register`,
      revocation_endpoint: `${APP_URL}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      revocation_endpoint_auth_methods_supported: [
        'none',
        'client_secret_basic',
        'client_secret_post',
      ],
      scopes_supported: ['read', 'write', 'handoffs'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    // Not an OpenID provider.
    expect(document).not.toHaveProperty('jwks_uri');
    expect(document).not.toHaveProperty('userinfo_endpoint');
    expect((await get(build(), '/.well-known/openid-configuration')).status).toBe(404);
  });

  it('are public documents: cached for five minutes and readable from any origin', async () => {
    const app = build();
    for (const path of [PRM, PRM_MCP, ASM]) {
      const res = await get(app, path);
      expect(res.headers.get('cache-control'), path).toBe('public, max-age=300');
      expect(res.headers.get('access-control-allow-origin'), path).toBe('*');
    }
  });

  it('every address comes from the origin of APP_URL, whatever path APP_URL carries', async () => {
    const app = build({ appUrl: `${APP_URL}/app/` });
    const document = await (await get(app, ASM)).json();
    expect(document.issuer).toBe(APP_URL);
    expect(document.token_endpoint).toBe(`${APP_URL}/oauth/token`);
    expect((await (await get(app, PRM)).json()).resource).toBe(`${APP_URL}/mcp`);
  });

  it('resource_name is the brand\u2019s product name', async () => {
    const acme = build({ brand: testBrand });
    expect(testBrand.productName).toBe('Acme Tasks');
    expect((await (await get(acme, PRM)).json()).resource_name).toBe('Acme Tasks');
    expect((await (await get(acme, PRM_MCP)).json()).resource_name).toBe('Acme Tasks');
    const standard = build();
    expect((await (await get(standard, PRM)).json()).resource_name).toBe(loadBrand({}).productName);
    expect(loadBrand({}).productName).not.toBe('Acme Tasks');
  });

  it('everything is 404 when MCP is disabled', async () => {
    const app = build({ mcp: { ...on, enabled: false } });
    for (const path of [PRM, PRM_MCP, ASM]) expect((await get(app, path)).status, path).toBe(404);
    expect((await register(app)).status).toBe(404);
  });

  it('the documents and registration are 404 without a signing key', async () => {
    const app = build({ mcp: { ...on, signingKey: null } });
    for (const path of [PRM, PRM_MCP, ASM]) expect((await get(app, path)).status, path).toBe(404);
    expect((await register(app)).status).toBe(404);
  });

  it('an app built without any MCP setting has no signing key, so the documents are off', async () => {
    const app = createApp({
      brand: loadBrand({}),
      db: getDb(),
      config: { appUrl: APP_URL, trustProxy: false },
    });
    for (const path of [PRM, PRM_MCP, ASM]) expect((await get(app, path)).status, path).toBe(404);
  });

  it('registration is served by the app, outside the cookie API: no Origin header is needed', async () => {
    const app = build();
    const res = await register(app);
    expect(res.status).toBe(201);
    expect((await res.json()).client_id).toMatch(/^dcr_/);
  });

  it('only GET reads a document', async () => {
    const app = build();
    for (const path of [PRM, PRM_MCP, ASM]) {
      const res = await app.fetch(new Request(`${APP_URL}${path}`, { method: 'POST' }));
      expect(res.status, path).toBe(404);
    }
  });
});
