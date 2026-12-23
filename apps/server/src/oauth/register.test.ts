import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { useSharedDatabase } from '../test/shared-database.ts';
import type { fetchClientMetadata } from './cimd.ts';
import {
  clientSecretFor,
  MAX_CLIENT_ID_LENGTH,
  resolveClient,
  verifyClientSecret,
} from './clients.ts';
import type { McpConfig } from './config.ts';
import { createRegisterRoute, MAX_REGISTRATION_BYTES } from './register.ts';

const key = new Uint8Array(randomBytes(48));
const config: McpConfig = { enabled: true, signingKey: key, allowedOrigins: [] };
const noCimd = vi.fn(async () => null) as unknown as typeof fetchClientMetadata;

function setup(opts: { config?: McpConfig; trustProxy?: boolean; clock?: { at: number } } = {}) {
  const clock = opts.clock ?? { at: Date.parse('2026-12-23T10:00:00Z') };
  const route = createRegisterRoute({
    config: opts.config ?? config,
    trustProxy: opts.trustProxy ?? false,
    now: () => new Date(clock.at),
  });
  const app = new Hono();
  app.route('/oauth', route);
  const post = (
    body: unknown,
    init: { ip?: string; headers?: Record<string, string>; raw?: boolean } = {},
  ): Promise<Answer> =>
    Promise.resolve(
      app.request(
        'http://app.example.test/oauth/register',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...init.headers },
          body: init.raw ? (body as string) : JSON.stringify(body),
        },
        { incoming: { socket: { remoteAddress: init.ip ?? '203.0.113.5' } } },
      ),
    );
  return { post, clock, app };
}

const valid = {
  client_name: 'Example client',
  redirect_uris: ['https://client.example.test/callback', 'http://127.0.0.1:33418/cb'],
};
// biome-ignore lint/suspicious/noExplicitAny: an answer is JSON that the tests read field by field
type Answer = Omit<Response, 'json'> & { json(): Promise<any> };

const resolveDeps = { key, cimd: noCimd, now: () => new Date('2026-12-23T10:00:00Z') };

describe('POST /oauth/register', () => {
  it('a valid public client gets a dcr_ id that resolves to the same redirects and name', async () => {
    const { post } = setup();
    const res = await post(valid);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = await res.json();
    expect(json.client_id).toMatch(/^dcr_[A-Za-z0-9_.-]+$/);
    expect(json).toMatchObject({
      client_id_issued_at: Math.floor(Date.parse('2026-12-23T10:00:00Z') / 1000),
      client_name: 'Example client',
      redirect_uris: valid.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read write handoffs',
    });
    expect(json).not.toHaveProperty('client_secret');
    expect(json).not.toHaveProperty('client_secret_expires_at');

    const client = await resolveClient(json.client_id, resolveDeps);
    expect(client).toEqual({
      clientId: json.client_id,
      kind: 'dcr',
      name: 'Example client',
      redirectUris: valid.redirect_uris,
      authMethod: 'none',
    });
  });

  it('a confidential client gets a secret that verifies and a wrong one fails', async () => {
    const { post } = setup();
    for (const method of ['client_secret_basic', 'client_secret_post']) {
      const res = await post({ ...valid, token_endpoint_auth_method: method });
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.token_endpoint_auth_method).toBe(method);
      expect(json.client_secret_expires_at).toBe(0);
      const client = await resolveClient(json.client_id, resolveDeps);
      expect(client?.authMethod).toBe(method);
      expect(json.client_secret).toBe(clientSecretFor(key, json.client_id));
      expect(
        verifyClientSecret(client as NonNullable<typeof client>, json.client_secret, key),
      ).toBe(true);
      expect(
        verifyClientSecret(client as NonNullable<typeof client>, `${json.client_secret}x`, key),
      ).toBe(false);
      expect(verifyClientSecret(client as NonNullable<typeof client>, undefined, key)).toBe(false);
    }
  });

  it('refuses redirect addresses that are not allowed', async () => {
    const { post } = setup();
    for (const uris of [
      ['javascript:alert(1)'],
      ['http://evil.test/cb'],
      ['https://a.test/cb#x'],
      ['https://u:p@a.test/cb'],
      ['myapp://cb'],
      [`https://a.test/${'a'.repeat(2049)}`],
      [],
      'https://a.test/cb',
      [42],
      ['https://a.test/ok', 'javascript:alert(1)'],
      undefined,
      Array.from({ length: 11 }, (_, i) => `https://client.example.test/cb${i}`),
    ]) {
      const res = await post({ ...valid, redirect_uris: uris });
      expect(res.status, JSON.stringify(uris)?.slice(0, 40)).toBe(400);
      expect((await res.json()).error).toBe('invalid_redirect_uri');
    }
  });

  it('accepts ten redirect addresses and merges duplicates', async () => {
    const { post } = setup();
    const ten = Array.from({ length: 10 }, (_, i) => `https://c.test/${i}`);
    expect((await post({ ...valid, redirect_uris: ten })).status).toBe(201);
    const merged = await (await post({ ...valid, redirect_uris: [ten[0], ten[0], ten[1]] })).json();
    expect(merged.redirect_uris).toEqual([ten[0], ten[1]]);
  });

  it('refuses metadata it cannot honour', async () => {
    const { post } = setup();
    for (const extra of [
      { token_endpoint_auth_method: 'private_key_jwt' },
      { token_endpoint_auth_method: 7 },
      { grant_types: ['password'] },
      { grant_types: ['authorization_code', 'implicit'] },
      { grant_types: [] },
      { grant_types: 'authorization_code' },
      { response_types: ['token'] },
      { response_types: ['code', 'id_token'] },
      { scope: 'read admin' },
      { scope: 'delete' },
      { scope: '' },
      { scope: 5 },
    ]) {
      const res = await post({ ...valid, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect((await res.json()).error).toBe('invalid_client_metadata');
    }
  });

  it('accepts a subset of grants and of scopes', async () => {
    const { post } = setup();
    const json = await (
      await post({ ...valid, grant_types: ['authorization_code'], scope: 'read  handoffs read' })
    ).json();
    expect(json.grant_types).toEqual(['authorization_code']);
    expect(json.scope).toBe('read handoffs');
  });

  it('refuses a body that is not a JSON object', async () => {
    const { post } = setup();
    for (const raw of ['', 'not json', '[]', 'null', '"text"', '5']) {
      const res = await post(raw, { raw: true });
      expect(res.status, raw).toBe(400);
      expect((await res.json()).error).toBe('invalid_client_metadata');
    }
    const wrongType = await post(JSON.stringify(valid), {
      raw: true,
      headers: { 'content-type': 'text/plain' },
    });
    expect(wrongType.status).toBe(400);
  });

  it('a bidi character in the name is removed', async () => {
    const { post } = setup();
    const json = await (await post({ ...valid, client_name: 'Example\u202Eevil' })).json();
    expect(json.client_name).toBe('Exampleevil');
    expect((await resolveClient(json.client_id, resolveDeps))?.name).toBe('Exampleevil');
  });

  it('a missing or odd name becomes the default one', async () => {
    const { post } = setup();
    expect((await (await post({ redirect_uris: valid.redirect_uris })).json()).client_name).toBe(
      'MCP client',
    );
    expect((await (await post({ ...valid, client_name: 42 })).json()).client_name).toBe(
      'MCP client',
    );
    expect(
      (await (await post({ ...valid, client_name: 'x'.repeat(200) })).json()).client_name,
    ).toHaveLength(64);
  });

  it('a registration whose id would pass 2048 characters -> 400 invalid_client_metadata', async () => {
    const { post } = setup();
    // Seven addresses of about 300 characters: valid one by one, too large once sealed.
    const long = (i: number) => `https://client.example.test/${i}/${'a'.repeat(300)}`;
    const res = await post({
      ...valid,
      redirect_uris: Array.from({ length: 7 }, (_, i) => long(i)),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_client_metadata');
    // A registration that stays under the limit is accepted, and its id is within it.
    const ok = await post({
      ...valid,
      redirect_uris: Array.from({ length: 3 }, (_, i) => long(i)),
    });
    expect(ok.status).toBe(201);
    expect((await ok.json()).client_id.length).toBeLessThanOrEqual(2048);
  });

  it('two registrations at different times get different ids and secrets', async () => {
    const { post, clock } = setup();
    const a = await (
      await post({ ...valid, token_endpoint_auth_method: 'client_secret_post' })
    ).json();
    clock.at += 1000;
    const b = await (
      await post({ ...valid, token_endpoint_auth_method: 'client_secret_post' })
    ).json();
    expect(a.client_id).not.toBe(b.client_id);
    expect(a.client_secret).not.toBe(b.client_secret);
  });

  it('the 21st registration from one address in an hour -> 429', async () => {
    const { post, clock } = setup();
    for (let i = 0; i < 20; i++) expect((await post(valid)).status, `request ${i + 1}`).toBe(201);
    const limited = await post(valid);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another address has its own budget; the first one is free again an hour later.
    expect((await post(valid, { ip: '203.0.113.99' })).status).toBe(201);
    clock.at += 60 * 60 * 1000 + 1;
    expect((await post(valid)).status).toBe(201);
  });

  it('invalid requests count against the limit too', async () => {
    const { post } = setup();
    for (let i = 0; i < 20; i++) await post({ redirect_uris: [] });
    expect((await post(valid)).status).toBe(429);
  });

  it('an address is a /64 for IPv6, and x-forwarded-for counts only behind a trusted proxy', async () => {
    const plain = setup();
    for (let i = 0; i < 20; i++) {
      await plain.post(valid, { headers: { 'x-forwarded-for': `198.51.100.${i}` } });
    }
    // Header ignored: all 21 came from the same socket address.
    expect(
      (await plain.post(valid, { headers: { 'x-forwarded-for': '198.51.100.200' } })).status,
    ).toBe(429);

    const v6 = setup();
    for (let i = 0; i < 20; i++) await v6.post(valid, { ip: `2001:db8:1:2:${i}::1` });
    expect((await v6.post(valid, { ip: '2001:db8:1:2:ffff::9' })).status).toBe(429);

    const proxied = setup({ trustProxy: true });
    for (let i = 0; i < 20; i++) {
      await proxied.post(valid, { headers: { 'x-forwarded-for': '198.51.100.7' } });
    }
    expect(
      (await proxied.post(valid, { headers: { 'x-forwarded-for': '198.51.100.7' } })).status,
    ).toBe(429);
    expect(
      (await proxied.post(valid, { headers: { 'x-forwarded-for': '198.51.100.8' } })).status,
    ).toBe(201);
  });

  it('a 17 KiB body -> 413', async () => {
    const { post } = setup();
    const big = { ...valid, padding: 'x'.repeat(MAX_REGISTRATION_BYTES + 1024) };
    const res = await post(big);
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('invalid_client_metadata');
    // A chunked body of the same size is cut too.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(big)));
        controller.close();
      },
    });
    const streamed = await setup().app.request(
      'http://app.example.test/oauth/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stream,
        duplex: 'half',
      } as RequestInit,
      { incoming: { socket: { remoteAddress: '203.0.113.6' } } },
    );
    expect(streamed.status).toBe(413);
  });

  it('is a 404 when MCP is off or there is no signing key, and does not count against the limit', async () => {
    for (const off of [
      { ...config, enabled: false },
      { ...config, signingKey: null },
    ]) {
      const { post } = setup({ config: off });
      for (let i = 0; i < 25; i++) expect((await post(valid)).status).toBe(404);
    }
  });

  it('only POST is served', async () => {
    const { app } = setup();
    expect((await app.request('http://app.example.test/oauth/register')).status).toBe(404);
  });
});

describe('registration stores nothing', () => {
  const getDb = useSharedDatabase();

  async function rowCounts(): Promise<Record<string, number>> {
    const db = getDb();
    const tables = await db.orm.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`,
    );
    const counts: Record<string, number> = {};
    for (const row of tables.rows as { table_name: string }[]) {
      const result = await db.pool.query(`select count(*)::int as n from "${row.table_name}"`);
      counts[row.table_name] = result.rows[0].n;
    }
    return counts;
  }

  it('no table changes: the row counts of every table are equal before and after', async () => {
    const before = await rowCounts();
    expect(Object.keys(before).length).toBeGreaterThan(20);
    // The tables of connected clients are among the ones compared.
    for (const table of ['member_token', 'mcp_grant', 'oauth_code', 'mcp_call']) {
      expect(before, table).toHaveProperty(table);
    }
    const { post } = setup();
    for (let i = 0; i < 5; i++) {
      expect(
        (await post({ ...valid, token_endpoint_auth_method: 'client_secret_basic' })).status,
      ).toBe(201);
    }
    expect((await post({ redirect_uris: ['javascript:alert(1)'] })).status).toBe(400);
    expect(await rowCounts()).toEqual(before);
  });

  it('MAX_CLIENT_ID_LENGTH equals the length check of the stored grant', async () => {
    const result = await getDb().pool.query(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'mcp_grant_client_id_length'`,
    );
    const limit = /<=\s*(\d+)/.exec(result.rows[0]?.def ?? '')?.[1];
    expect(Number(limit)).toBe(MAX_CLIENT_ID_LENGTH);
  });

  it('the registration code has no way to write: it imports no database module and takes no orm', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'register.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/db\.ts|\borm\b|drizzle/);
  });
});
