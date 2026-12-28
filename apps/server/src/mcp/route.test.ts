import { randomBytes } from 'node:crypto';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { defineTool, pageInput } from '@torch/mcp';
import { memberToken } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../app.ts';
import { readHandoffLimits } from '../handoffs/files/limits.ts';
import type { McpConfig } from '../oauth/config.ts';
import { testBrand } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeConnection, makePersonalToken } from '../test/member-tokens.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMemberTokenAuth, type McpCaller } from '../tokens/authenticate.ts';
import { createToolBudget } from './budget.ts';
import { type BoundTool, bindTool } from './context.ts';
import { createMcpRoutes } from './route.ts';
import { createToolServer } from './server.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/route.test] SKIPPED the /mcp route tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

const APP_URL = 'http://app.example.test';
const MODERN = '2026-07-28';
const LEGACY = '2025-06-18';
const MIB = 1024 * 1024;

const probe = (name: string, scope: 'read' | 'write' | 'handoffs') =>
  defineTool({
    name,
    title: `Probe ${name}`,
    description: 'A tool of the route tests.',
    scope,
    hints: {
      readOnlyHint: scope === 'read',
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    input: z.object({ text: z.string().max(100).default('hi'), ...pageInput }),
    output: z.object({ echo: z.string(), by: z.string() }),
  });

describe.skipIf(!databaseUrl)('the /mcp endpoint', () => {
  const getDb = useSharedDatabase();
  const runs: string[] = [];
  const logged: string[] = [];

  function tools(): BoundTool[] {
    const echo = (name: string, scope: 'read' | 'write' | 'handoffs') =>
      bindTool(probe(name, scope), async (ctx, input) => {
        runs.push(name);
        return { ok: true, data: { echo: input.text, by: ctx.actor.memberId } };
      });
    return [
      echo('probe_read', 'read'),
      echo('probe_write', 'write'),
      echo('probe_handoffs', 'handoffs'),
      bindTool(probe('probe_fail', 'read'), async () => ({
        ok: false,
        error: 'not_found',
        message: 'Nothing here.',
      })),
      bindTool(probe('probe_throw', 'read'), async () => {
        throw new Error('select secret_column from hidden_table where marker = $1 -- stack-marker');
      }),
    ];
  }

  async function setup(opts: { config?: Partial<McpConfig>; visible?: boolean } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const clock = { current: new Date() };
    const config: McpConfig = {
      enabled: true,
      signingKey: new Uint8Array(randomBytes(32)),
      allowedOrigins: ['https://allowed.example.test'],
      ...opts.config,
    };
    const app = new Hono().route(
      '/',
      createMcpRoutes({
        orm: db.orm,
        config,
        appUrl: APP_URL,
        brand: testBrand,
        storage: undefined,
        handoffLimits: readHandoffLimits({}),
        tools: tools(),
        now: () => new Date(clock.current),
        ...(opts.visible ? { toolVisibility: () => true } : {}),
      }),
    );
    const call = (init: RequestInit = {}) => app.request('/mcp', { method: 'POST', ...init });
    const ok = (path: string, init: RequestInit = {}) => app.request(path, init);
    return { db, f, app, call, ok, clock, config };
  }

  const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
  const jsonHeaders = (version = LEGACY): Record<string, string> => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': version,
  });

  const rpc = (method: string, params: Record<string, unknown> = {}, id: number | string = 1) => ({
    jsonrpc: '2.0',
    id,
    method,
    params,
  });
  const toolCall = (name: string, args: Record<string, unknown> = {}, id = 1) =>
    rpc('tools/call', { name, arguments: args }, id);

  /** One message in the 2026 wire format: the envelope in `_meta` and the routing headers. */
  function modern(method: string, params: Record<string, unknown> = {}) {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'route-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    };
    const headers: Record<string, string> = {
      ...jsonHeaders(MODERN),
      'mcp-method': method,
    };
    if (method === 'tools/call') headers['mcp-name'] = String(params.name);
    return { body, headers };
  }

  /** The JSON-RPC answer of a response that is JSON or a one-message event stream. */
  async function answer(response: Response): Promise<Record<string, unknown>> {
    const text = await response.text();
    const data =
      text.startsWith('event:') || text.startsWith('data:')
        ? (text.split('\n').find((line) => line.startsWith('data: ')) ?? 'data: {}').slice(6)
        : text;
    return JSON.parse(data || '{}') as Record<string, unknown>;
  }

  beforeEach(() => {
    runs.length = 0;
    logged.length = 0;
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('createApp serves /mcp when MCP is on and leaves it out when MCP is off', async () => {
    const db = getDb();
    const make = (mcp: McpConfig) =>
      createApp({ brand: testBrand, db, config: { appUrl: APP_URL, trustProxy: false }, mcp });
    const on = make({ enabled: true, signingKey: null, allowedOrigins: [] });
    const off = make({ enabled: false, signingKey: null, allowedOrigins: [] });
    const send = (app: ReturnType<typeof make>) =>
      app.fetch(
        new Request(`${APP_URL}/mcp`, { method: 'POST', headers: jsonHeaders(), body: '{}' }),
      );
    expect((await send(on)).status).toBe(401);
    expect((await send(off)).status).toBe(404);
  });

  // ---- (0) method ----
  it('GET, HEAD, PUT, PATCH and DELETE answer 405 with Allow: POST, before any other check', async () => {
    const { ok } = await setup();
    for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
      // No token, a bad origin, a huge declared size: the method is refused first.
      const response = await ok('/mcp', {
        method,
        headers: { origin: 'https://evil.example.test', 'content-length': String(5 * MIB) },
      });
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow'), method).toBe('POST');
    }
  });

  it('OPTIONS from a listed origin is a preflight; from anybody else it is 405', async () => {
    const { ok } = await setup();
    const listed = await ok('/mcp', {
      method: 'OPTIONS',
      headers: { origin: 'https://allowed.example.test', 'access-control-request-method': 'POST' },
    });
    expect(listed.status).toBe(204);
    expect(listed.headers.get('access-control-allow-origin')).toBe('https://allowed.example.test');
    expect(listed.headers.get('access-control-allow-methods')).toBe('POST');
    const allowedHeaders = (listed.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    for (const header of [
      'authorization',
      'content-type',
      'mcp-protocol-version',
      'mcp-method',
      'mcp-name',
    ]) {
      expect(allowedHeaders).toContain(header);
    }
    expect(listed.headers.get('vary')).toContain('Origin');

    const stranger = await ok('/mcp', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example.test' },
    });
    expect(stranger.status).toBe(405);
    expect(stranger.headers.get('access-control-allow-origin')).toBeNull();
    expect((await ok('/mcp', { method: 'OPTIONS' })).status).toBe(405);
  });

  // ---- (1) switched off ----
  it('MCP_ENABLED=false makes /mcp answer 404 for every method', async () => {
    const { ok } = await setup({ config: { enabled: false } });
    for (const method of ['POST', 'GET', 'OPTIONS']) {
      expect((await ok('/mcp', { method })).status, method).toBe(404);
    }
  });

  // ---- (2) origin ----
  it('an Origin that is not listed is 403, with or without a token, and a listed one gets CORS headers', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const body = JSON.stringify(toolCall('probe_read'));

    const stranger = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret), origin: 'https://evil.example.test' },
      body,
    });
    expect(stranger.status).toBe(403);
    expect(stranger.headers.get('access-control-allow-origin')).toBeNull();
    expect(
      (await call({ headers: { ...jsonHeaders(), origin: 'https://evil.example.test' }, body }))
        .status,
    ).toBe(403);
    // "null" is an origin too (a sandboxed page).
    expect(
      (await call({ headers: { ...jsonHeaders(), ...bearer(token.secret), origin: 'null' }, body }))
        .status,
    ).toBe(403);
    expect(runs).toEqual([]);

    const listed = await call({
      headers: {
        ...jsonHeaders(),
        ...bearer(token.secret),
        origin: 'https://allowed.example.test',
      },
      body,
    });
    expect(listed.status).toBe(200);
    expect(listed.headers.get('access-control-allow-origin')).toBe('https://allowed.example.test');
    expect(listed.headers.get('access-control-expose-headers')?.toLowerCase()).toContain(
      'www-authenticate',
    );

    // A refusal is readable by the listed page too.
    const refused = await call({
      headers: { ...jsonHeaders(), origin: 'https://allowed.example.test' },
      body,
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('access-control-allow-origin')).toBe('https://allowed.example.test');
  });

  it('a request with no Origin header is not a browser page and passes this check', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('probe_read')),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  // ---- (3) size ----
  it('a declared body over 1 MiB is 413 before the token is looked at', async () => {
    const { call } = await setup();
    const response = await call({
      headers: { ...jsonHeaders(), 'content-length': String(MIB + 1) },
      body: 'x'.repeat(10),
    });
    expect(response.status).toBe(413);
  });

  it('a body over 1 MiB with no declared length is 413 once the token is accepted, and never reaches a tool', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const chunk = new TextEncoder().encode(`${'x'.repeat(64 * 1024)}`);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: stream,
      // Node's fetch needs this for a streamed body.
      duplex: 'half',
    } as RequestInit);
    expect(response.status).toBe(413);
    expect(runs).toEqual([]);
  });

  // ---- (4) authentication ----
  it('no credential is 401 with the challenge of the protected resource and the scopes', async () => {
    const { call } = await setup();
    const response = await call({
      headers: jsonHeaders(),
      body: JSON.stringify(toolCall('probe_read')),
    });
    const challenge = response.headers.get('www-authenticate') ?? '';
    expect(response.status).toBe(401);
    expect(challenge).toContain(
      `resource_metadata="${APP_URL}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(challenge).toContain('scope="read write handoffs"');
    expect(challenge).not.toContain('error=');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('a token that is refused adds error="invalid_token" to the challenge', async () => {
    const { call } = await setup();
    const bogus = `trchp_${randomBytes(32).toString('base64url')}`;
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(bogus) },
      body: JSON.stringify(toolCall('probe_read')),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    const malformed = await call({
      headers: { ...jsonHeaders(), authorization: 'Bearer nope' },
      body: '{}',
    });
    expect(malformed.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('without OAUTH_SIGNING_KEY the challenge is only the realm', async () => {
    const { call } = await setup({ config: { signingKey: null } });
    const response = await call({ headers: jsonHeaders(), body: '{}' });
    expect(response.status).toBe(401);
    const challenge = response.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('Bearer realm="mcp"');
    expect(challenge).not.toContain('resource_metadata');
  });

  it('a session cookie and no bearer is 401: cookies are ignored here', async () => {
    const { call } = await setup();
    const response = await call({
      headers: { ...jsonHeaders(), cookie: 'session=anything; __Host-session=anything' },
      body: JSON.stringify(toolCall('probe_read')),
    });
    expect(response.status).toBe(401);
    expect(runs).toEqual([]);
  });

  it('a service token is 401 like an unknown token', async () => {
    const { call, f, db } = await setup();
    const service = await makeServiceToken(db, f);
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(service.secret) },
      body: JSON.stringify(toolCall('probe_read')),
    });
    expect(response.status).toBe(401);
    expect(runs).toEqual([]);
  });

  it('a revoked token is refused at its next call', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const headers = { ...jsonHeaders(), ...bearer(token.secret) };
    const body = JSON.stringify(toolCall('probe_read'));
    expect((await call({ headers, body })).status).toBe(200);
    await db.orm
      .update(memberToken)
      .set({ revokedAt: new Date() })
      .where(eq(memberToken.id, token.tokenId));
    expect((await call({ headers, body })).status).toBe(401);
  });

  // ---- (5) rate limit ----
  it('over the limit of a token is 429 with Retry-After, and another token is not slowed', async () => {
    const { call, f, db } = await setup();
    const slow = await makePersonalToken(db, f, { scopes: ['read'] });
    const other = await makePersonalToken(db, f, {
      scopes: ['read'],
      memberId: f.members.admin.id,
    });
    await db.orm
      .update(memberToken)
      .set({ rateLimitPerMinute: 2 })
      .where(eq(memberToken.id, slow.tokenId));
    const body = JSON.stringify(toolCall('probe_read'));
    const send = (secret: string) =>
      call({ headers: { ...jsonHeaders(), ...bearer(secret) }, body });

    expect((await send(slow.secret)).status).toBe(200);
    expect((await send(slow.secret)).status).toBe(200);
    const limited = await send(slow.secret);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(runs).toHaveLength(2);
    expect((await send(other.secret)).status).toBe(200);
  });

  // ---- (6) scope gate ----
  it('a tool call whose scope the token lacks is 403 with the scopes to ask for, and the tool does not run', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('probe_write')),
    });
    expect(response.status).toBe(403);
    const challenge = response.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="read write"');
    expect(challenge).toContain(
      `resource_metadata="${APP_URL}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(runs).toEqual([]);
  });

  it('the gate reads the tool name in the BODY: a header that names another tool is 400', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const auth = bearer(token.secret);

    // Header says an allowed tool, body asks for a forbidden one.
    const m = modern('tools/call', { name: 'probe_write', arguments: {} });
    const disguised = await call({
      headers: { ...m.headers, ...auth, 'mcp-name': 'probe_read' },
      body: JSON.stringify(m.body),
    });
    expect(disguised.status).toBe(400);

    // Header says a forbidden tool, body asks for an allowed one: also a mismatch, and nothing runs.
    const n = modern('tools/call', { name: 'probe_read', arguments: {} });
    const reversed = await call({
      headers: { ...n.headers, ...auth, 'mcp-name': 'probe_write' },
      body: JSON.stringify(n.body),
    });
    expect(reversed.status).toBe(400);

    // A method header that disagrees with the body is refused too.
    const o = modern('tools/call', { name: 'probe_read', arguments: {} });
    const wrongMethod = await call({
      headers: { ...o.headers, ...auth, 'mcp-method': 'tools/list' },
      body: JSON.stringify(o.body),
    });
    expect(wrongMethod.status).toBe(400);

    // No header at all: the body alone decides (403 for the forbidden one).
    const bare = await call({
      headers: { ...jsonHeaders(), ...auth },
      body: JSON.stringify(toolCall('probe_write')),
    });
    expect(bare.status).toBe(403);
    expect(runs).toEqual([]);
  });

  it('a JSON-RPC batch is 400, even when every call in it is allowed, and nothing runs', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read', 'write'] });
    const headers = { ...jsonHeaders(), ...bearer(token.secret) };
    const allowed = await call({
      headers,
      body: JSON.stringify([toolCall('probe_read', {}, 1), toolCall('probe_read', {}, 2)]),
    });
    expect(allowed.status).toBe(400);
    const mixed = await call({
      headers,
      body: JSON.stringify([toolCall('probe_read', {}, 1), toolCall('probe_handoffs', {}, 2)]),
    });
    expect(mixed.status).toBe(400);
    expect(runs).toEqual([]);
  });

  it('a body that is not JSON, or not an object, is 400', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const headers = { ...jsonHeaders(), ...bearer(token.secret) };
    for (const body of ['not json', '"text"', '42', 'null', '']) {
      expect((await call({ headers, body })).status, body).toBe(400);
    }
  });

  // ---- (7) the SDK ----
  it('tools/list lists no write or handoff tool for a read-only token', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(rpc('tools/list')),
    });
    const names = ((await answer(response)).result as { tools: { name: string }[] }).tools
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(['probe_fail', 'probe_read', 'probe_throw']);
  });

  it('tools/list for a token with every scope lists every tool, with its hints', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read', 'write', 'handoffs'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(rpc('tools/list')),
    });
    const list = (
      (await answer(response)).result as {
        tools: {
          name: string;
          annotations: Record<string, boolean>;
          inputSchema: { type: string };
          outputSchema: { type: string };
        }[];
      }
    ).tools;
    expect(list.map((t) => t.name).sort()).toEqual([
      'probe_fail',
      'probe_handoffs',
      'probe_read',
      'probe_throw',
      'probe_write',
    ]);
    const write = list.find((t) => t.name === 'probe_write');
    expect(write?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(write?.inputSchema.type).toBe('object');
    expect(write?.outputSchema.type).toBe('object');
  });

  it('a tool result is structuredContent plus one text block with the same JSON', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('probe_read', { text: 'hello' })),
    });
    expect(response.status).toBe(200);
    const result = (await answer(response)).result as {
      structuredContent: unknown;
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    expect(result.structuredContent).toEqual({ echo: 'hello', by: token.memberId });
    expect(result.content).toHaveLength(1);
    expect(result.content[0]?.type).toBe('text');
    expect(JSON.parse(result.content[0]?.text ?? '')).toEqual(result.structuredContent);
    expect(result.isError ?? false).toBe(false);
  });

  it('a failed outcome is isError with { error, message }', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('probe_fail')),
    });
    const result = (await answer(response)).result as {
      isError: boolean;
      content: { text: string }[];
    };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? '')).toEqual({
      error: 'not_found',
      message: 'Nothing here.',
    });
  });

  it('input that fails the schema is refused like any other tool error, and the tool does not run', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const auth = bearer(token.secret);
    const legacy = await call({
      headers: { ...jsonHeaders(), ...auth },
      body: JSON.stringify(toolCall('probe_read', { limit: 1000, text: 'text-marker' })),
    });
    const m = modern('tools/call', {
      name: 'probe_read',
      arguments: { limit: 1000, text: 'text-marker' },
    });
    const current = await call({
      headers: { ...m.headers, ...auth },
      body: JSON.stringify(m.body),
    });
    for (const response of [legacy, current]) {
      expect(response.status).toBe(200);
      const result = (await answer(response)).result as {
        isError: boolean;
        content: { text: string }[];
      };
      expect(result.isError).toBe(true);
      // The message names the field and the rule, not what was sent.
      expect(JSON.parse(result.content[0]?.text ?? '')).toEqual({
        error: 'invalid_input',
        message: expect.stringMatching(
          /^These arguments are not valid: limit \(Too big: expected number to be <=\d+\)\.$/,
        ),
      });
      expect(result.content[0]?.text).not.toContain('text-marker');
    }
    expect(runs).toEqual([]);
  });

  it('a tool that throws answers a generic error: nothing of the exception reaches the client', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('probe_throw', { text: 'argument-marker' })),
    });
    const text = await response.text();
    expect(response.status).toBe(200);
    for (const secret of [
      'select',
      'hidden_table',
      'secret_column',
      'stack-marker',
      'route.test',
      'node_modules',
      'at ',
    ]) {
      expect(text).not.toContain(secret);
    }
    const result = (
      JSON.parse(
        text.startsWith('{')
          ? text
          : (text.split('\n').find((l) => l.startsWith('data: ')) ?? 'data: {}').slice(6),
      ) as { result: { isError: boolean; content: { text: string }[] } }
    ).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? '')).toEqual({
      error: 'internal',
      message: 'The tool failed. Try again later.',
    });

    // The server log has the class and the place, and neither the message nor the argument.
    const lines = logged.join('\n');
    expect(lines).toContain('probe_throw');
    expect(lines).toContain('Error');
    expect(lines).not.toContain('argument-marker');
    expect(lines).not.toContain('hidden_table');
    expect(lines).not.toContain('stack-marker');
  });

  it('the 2026-07-28 request without MCP-Protocol-Version is 400 (pinned SDK behaviour)', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const m = modern('tools/list');
    const { 'mcp-protocol-version': _version, ...headers } = m.headers;
    const response = await call({
      headers: { ...headers, ...bearer(token.secret) },
      body: JSON.stringify(m.body),
    });
    expect(response.status).toBe(400);
  });

  it('a 2026-07-28 tools/call works with the envelope and the routing headers', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const m = modern('tools/call', { name: 'probe_read', arguments: { text: 'modern' } });
    const response = await call({
      headers: { ...m.headers, ...bearer(token.secret) },
      body: JSON.stringify(m.body),
    });
    expect(response.status).toBe(200);
    const result = (await answer(response)).result as { structuredContent: { echo: string } };
    expect(result.structuredContent.echo).toBe('modern');
  });

  it('a 2025-06-18 initialize works without a session id (legacy)', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders('2025-06-18'), ...bearer(token.secret) },
      body: JSON.stringify(
        rpc('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'legacy', version: '1' },
        }),
      ),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    const result = (await answer(response)).result as {
      serverInfo: { name: string; title: string };
      instructions: string;
      protocolVersion: string;
    };
    expect(result.serverInfo.name).toBe('acme-tasks');
    expect(result.serverInfo.title).toBe('Acme Tasks');
    expect(result.instructions).toContain('Acme Tasks');
  });

  it('a connection token (OAuth) reaches the endpoint like a personal one', async () => {
    const { call, f, db } = await setup();
    const token = await makeConnection(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('probe_read')),
    });
    expect(response.status).toBe(200);
  });

  // ---- the two fences, each proved with the other one bypassed ----
  it('fence 1 alone: with every tool registered, the 403 gate still refuses and the tool does not run', async () => {
    const { call, f, db } = await setup({ visible: true });
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const list = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(rpc('tools/list')),
    });
    // The registry fence is open: the list shows the write tool ...
    const names = ((await answer(list)).result as { tools: { name: string }[] }).tools.map(
      (t) => t.name,
    );
    expect(names).toContain('probe_write');
    // ... and the gate is what stops the call.
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('probe_write')),
    });
    expect(response.status).toBe(403);
    expect(runs).toEqual([]);
  });

  it('a call to a tool that is not registered for the token is an unknown tool, not a result', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const response = await call({
      headers: { ...jsonHeaders(), ...bearer(token.secret) },
      body: JSON.stringify(toolCall('no_such_tool')),
    });
    const body = await answer(response);
    expect(JSON.stringify(body)).not.toContain('structuredContent');
    expect(runs).toEqual([]);
  });

  it('server/discover answers with the product identity and the instructions (2026-07-28)', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const m = modern('server/discover');
    const response = await call({
      headers: { ...m.headers, ...bearer(token.secret) },
      body: JSON.stringify(m.body),
    });
    expect(response.status).toBe(200);
    const text = JSON.stringify(await answer(response));
    expect(text).toContain('acme-tasks');
    expect(text).toContain('Acme Tasks');
    expect(text).toContain('handoff_send');
  });

  it('a notification is acknowledged and a ping answers', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const headers = { ...jsonHeaders(), ...bearer(token.secret) };
    const note = await call({
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(note.status).toBe(202);
    const ping = await call({ headers, body: JSON.stringify(rpc('ping')) });
    expect(ping.status).toBe(200);
  });

  it('a request to hold a stream open (subscriptions/listen) does not keep the connection', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const m = modern('subscriptions/listen', { notifications: { toolsListChanged: true } });
    const response = await Promise.race([
      call({ headers: { ...m.headers, ...bearer(token.secret) }, body: JSON.stringify(m.body) }),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 1500)),
    ]);
    expect(response).not.toBe('open');
  });

  it('fence 2 alone: with no 403 gate in front, the server registers only the tools the scopes allow', async () => {
    const { f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const caller = await createMemberTokenAuth({ orm: db.orm }).authenticate(
      new Request('http://x.test/mcp', { headers: bearer(token.secret) }),
    );
    expect(caller).not.toBeNull();
    const handler = createMcpHandler(
      () =>
        createToolServer(
          {
            identity: { name: 'x', title: 'X', version: '1' },
            instructions: '',
            context: (who) => ({
              orm: db.orm,
              actor: who.actor,
              caller: who,
              storage: undefined,
              handoffLimits: readHandoffLimits({}),
              appUrl: APP_URL,
              now: () => new Date(),
            }),
            record: async () => undefined,
            budget: createToolBudget(),
            tools: tools(),
          },
          caller as McpCaller,
        ),
      { legacy: 'stateless' },
    );
    const send = (body: unknown) =>
      handler.fetch(
        new Request('http://x.test/mcp', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify(body),
        }),
        { parsedBody: body },
      );
    const list = await answer(await send(rpc('tools/list')));
    expect((list.result as { tools: { name: string }[] }).tools.map((t) => t.name).sort()).toEqual([
      'probe_fail',
      'probe_read',
      'probe_throw',
    ]);
    const forbidden = JSON.stringify(await answer(await send(toolCall('probe_write'))));
    expect(forbidden).not.toContain('structuredContent');
    expect(runs).toEqual([]);
  });

  it('no log line contains a token', async () => {
    const { call, f, db } = await setup();
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const connection = await makeConnection(db, f, { scopes: ['read'] });
    const bogus = `trchp_${randomBytes(32).toString('base64url')}`;
    for (const secret of [token.secret, connection.secret, bogus]) {
      for (const name of ['probe_read', 'probe_throw', 'probe_write', 'probe_fail']) {
        await call({
          headers: { ...jsonHeaders(), ...bearer(secret) },
          body: JSON.stringify(toolCall(name)),
        });
      }
    }
    await call({ headers: { ...jsonHeaders(), ...bearer(token.secret) }, body: 'garbage' });
    for (const secret of [token.secret, connection.secret, bogus]) {
      expect(logged.join('\n')).not.toContain(secret);
      expect(logged.join('\n')).not.toContain(secret.slice(6));
    }
  });
});
