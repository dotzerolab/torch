import { randomBytes } from 'node:crypto';
import { defineTool, pageInput } from '@torch/mcp';
import { mcpCall, memberToken } from '@torch/shared/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readHandoffLimits } from '../handoffs/files/limits.ts';
import { actorOf, openSession, successOf } from '../test/admin-helpers.ts';
import { createAuthTestApp, testBrand } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeConnection, makePersonalToken } from '../test/member-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { listMcpCalls, recordMcpCall } from './calls.ts';
import { type BoundTool, bindTool } from './context.ts';
import { createMcpRoutes } from './route.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/calls.test] SKIPPED the call log tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

const APP_URL = 'http://app.example.test';
const MARKER = 'marker-4f9a1c7e-argument';

const probe = (name: string, scope: 'read' | 'write') =>
  defineTool({
    name,
    title: name,
    description: 'A tool of the call log tests.',
    scope,
    hints: {
      readOnlyHint: scope === 'read',
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    input: z.object({ text: z.string().max(200).default('hi'), ...pageInput }),
    output: z.object({ echo: z.string() }),
  });

const tools = (): BoundTool[] => [
  bindTool(probe('probe_read', 'read'), async (_ctx, input) => ({
    ok: true,
    data: { echo: `answer ${input.text}` },
  })),
  bindTool(probe('probe_write', 'write'), async () => ({ ok: true, data: { echo: 'written' } })),
  bindTool(probe('probe_fail', 'read'), async () => ({
    ok: false,
    error: 'not_found',
    message: 'Nothing here.',
  })),
  bindTool(probe('probe_throw', 'read'), async () => {
    throw new Error('boom');
  }),
];

describe.skipIf(!databaseUrl)('the call log', () => {
  const getDb = useSharedDatabase();

  beforeEach(() => {
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation(() => undefined);
    }
  });
  afterEach(() => vi.restoreAllMocks());

  async function setup(opts: { limit?: number } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const clock = { current: new Date() };
    const app = new Hono().route(
      '/',
      createMcpRoutes({
        orm: db.orm,
        config: { enabled: true, signingKey: new Uint8Array(randomBytes(32)), allowedOrigins: [] },
        appUrl: APP_URL,
        brand: testBrand,
        storage: undefined,
        handoffLimits: readHandoffLimits({}),
        tools: tools(),
        now: () => new Date(clock.current),
      }),
    );
    const token = await makePersonalToken(db, f, { scopes: ['read'], name: 'Laptop script' });
    if (opts.limit) {
      await db.orm
        .update(memberToken)
        .set({ rateLimitPerMinute: opts.limit })
        .where(eq(memberToken.id, token.tokenId));
    }
    // The answer of a legacy call is an event stream whose body ends when the call has: read it all, so the log row is
    // written by the time a test looks for it.
    const post = async (secret: string, body: unknown) => {
      const response = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify(body),
      });
      return new Response(await response.text(), response);
    };
    const callBody = (name: string, args: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const send = (name: string, args: Record<string, unknown> = {}, secret = token.secret) =>
      post(secret, callBody(name, args));
    const rows = () =>
      db.orm
        .select()
        .from(mcpCall)
        .where(eq(mcpCall.workspaceId, f.workspaceId))
        .orderBy(asc(mcpCall.createdAt), asc(mcpCall.id));
    return { db, f, app, clock, token, send, post, callBody, rows };
  }

  it('a successful call writes one ok row with the tool and the client name', async () => {
    const { send, rows, token, f } = await setup();
    expect((await send('probe_read')).status).toBe(200);
    const [row, ...rest] = await rows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      workspaceId: f.workspaceId,
      memberId: token.memberId,
      tokenId: token.tokenId,
      grantId: null,
      clientName: 'Laptop script',
      tool: 'probe_read',
      outcome: 'ok',
    });
    expect(row?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('a call made through a connection records its grant id and the connection name', async () => {
    const { db, f, post, callBody } = await setup();
    const connection = await makeConnection(db, f, {
      scopes: ['read'],
      clientName: 'Example client',
    });
    const response = await post(connection.secret, callBody('probe_read', {}));
    expect(response.status).toBe(200);
    const [row] = await db.orm
      .select()
      .from(mcpCall)
      .where(and(eq(mcpCall.workspaceId, f.workspaceId), eq(mcpCall.tokenId, connection.tokenId)));
    expect(row).toMatchObject({
      grantId: connection.grantId,
      clientName: 'Example client',
      outcome: 'ok',
    });
  });

  it('a tool error writes tool_error', async () => {
    const { send, rows } = await setup();
    await send('probe_fail');
    expect((await rows()).map((r) => [r.tool, r.outcome])).toEqual([['probe_fail', 'tool_error']]);
  });

  it('a throw writes error, an argument the schema refuses writes tool_error, an unknown tool writes tool_error as "unknown"', async () => {
    const { send, rows } = await setup();
    await send('probe_throw');
    await send('probe_read', { limit: 1000, text: MARKER });
    await send(`no_such_tool_${MARKER}`);
    expect((await rows()).map((r) => [r.tool, r.outcome])).toEqual([
      ['probe_throw', 'error'],
      ['probe_read', 'tool_error'],
      ['unknown', 'tool_error'],
    ]);
  });

  it('a scope refusal writes refused', async () => {
    const { send, rows } = await setup();
    expect((await send('probe_write')).status).toBe(403);
    expect((await rows()).map((r) => [r.tool, r.outcome])).toEqual([['probe_write', 'refused']]);
  });

  it('a flood writes one rate_limited row per minute', async () => {
    const { send, rows, clock } = await setup({ limit: 1 });
    expect((await send('probe_read')).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await send('probe_read')).status).toBe(429);
    expect((await rows()).map((r) => r.outcome)).toEqual(['ok', 'rate_limited']);

    // The next minute: the call goes through again, and the next flood is logged once more.
    clock.current = new Date(clock.current.getTime() + 61_000);
    expect((await send('probe_read')).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await send('probe_read')).status).toBe(429);
    expect((await rows()).map((r) => r.outcome)).toEqual([
      'ok',
      'rate_limited',
      'ok',
      'rate_limited',
    ]);
  });

  it('no column holds an argument or an answer', async () => {
    const { send, rows } = await setup();
    await send('probe_read', { text: MARKER });
    await send('probe_fail', { text: MARKER });
    await send('probe_throw', { text: MARKER });
    await send('probe_read', { text: MARKER, limit: 5000 });
    await send('probe_write', { text: MARKER });
    const all = await rows();
    expect(all).toHaveLength(5);
    expect(JSON.stringify(all)).not.toContain(MARKER);
    expect(JSON.stringify(all)).not.toContain('answer');
    // The row has exactly the metadata columns.
    expect(Object.keys(all[0] ?? {}).sort()).toEqual(
      [
        'clientName',
        'createdAt',
        'durationMs',
        'grantId',
        'id',
        'memberId',
        'outcome',
        'tokenId',
        'tool',
        'workspaceId',
      ].sort(),
    );
  });

  it('calls to tools/list or ping are not tool calls and write nothing', async () => {
    const { post, rows, token } = await setup();
    await post(token.secret, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await post(token.secret, { jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(await rows()).toEqual([]);
  });

  it('a failed log write does not fail the call, and the log line has the name and code only', async () => {
    const { db, send } = await setup();
    const insert = vi.spyOn(db.orm, 'insert').mockImplementation(() => {
      throw Object.assign(new Error('insert failed with marker-secret-detail'), { code: '08006' });
    });
    const response = await send('probe_read', { text: 'hello' });
    insert.mockRestore();
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('answer hello');
    const lines = vi
      .mocked(console.error)
      .mock.calls.map((call) => call.map(String).join(' '))
      .join('\n');
    expect(lines).toContain('mcp call log failed');
    expect(lines).toContain('08006');
    expect(lines).not.toContain('marker-secret-detail');
  });

  it('recordMcpCall never throws', async () => {
    const { db, f, token } = await setup();
    await expect(
      recordMcpCall(db.orm, {
        workspaceId: f.workspaceId,
        memberId: token.memberId,
        tokenId: token.tokenId,
        grantId: null,
        clientName: 'Example client',
        // The table refuses an empty tool name.
        tool: '',
        outcome: 'ok',
        durationMs: 1,
      }),
    ).resolves.toBeUndefined();
  });

  // ---- reading the history ----
  async function history() {
    const { db, f, token } = await setup();
    const t = createAuthTestApp(db);
    const cookies = {} as Record<'owner' | 'admin' | 'member' | 'guest', string>;
    for (const role of ['owner', 'admin', 'member', 'guest'] as const) {
      cookies[role] = (await openSession(db.orm, f.workspaceId, f.members[role].id)).cookie;
    }
    const row = (memberId: string, tool: string) => ({
      workspaceId: f.workspaceId,
      memberId,
      tokenId: token.tokenId,
      grantId: null,
      clientName: 'Example client',
      tool,
      outcome: 'ok' as const,
      durationMs: 3,
    });
    for (let i = 0; i < 5; i++) await recordMcpCall(db.orm, row(f.members.member.id, `tool_${i}`));
    await recordMcpCall(db.orm, row(f.members.admin.id, 'admin_tool'));
    const base = `/api/w/${f.workspaceId}/mcp/calls`;
    const get = (cookie: string | undefined, query = '') =>
      t.request('GET', `${base}${query}`, undefined, { cookie });
    return { db, f, cookies, get, base };
  }

  it('a member lists their own calls, newest first, and nobody else’s', async () => {
    const { get, cookies } = await history();
    const response = await get(cookies.member);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as {
      items: { tool: string; memberId: string }[];
      nextCursor: string | null;
    };
    expect(body.items.map((item) => item.tool)).toEqual([
      'tool_4',
      'tool_3',
      'tool_2',
      'tool_1',
      'tool_0',
    ]);
    expect(body.nextCursor).toBeNull();
    expect(Object.keys(body.items[0] ?? {}).sort()).toEqual([
      'clientName',
      'createdAt',
      'durationMs',
      'id',
      'memberId',
      'outcome',
      'tool',
    ]);
  });

  it('another member gets 404 for somebody else’s calls, and an admin lists anyone’s', async () => {
    const { get, cookies, f } = await history();
    const other = `?member=${f.members.member.id}`;
    expect((await get(cookies.guest, other)).status).toBe(404);
    expect((await get(cookies.member, `?member=${f.members.admin.id}`)).status).toBe(404);
    const asAdmin = await get(cookies.admin, other);
    expect(asAdmin.status).toBe(200);
    expect(((await asAdmin.json()) as { items: unknown[] }).items).toHaveLength(5);
    expect((await get(cookies.owner, other)).status).toBe(200);
    // An id that is no member of the workspace is the same 404, for an admin too.
    expect((await get(cookies.admin, `?member=${crypto.randomUUID()}`)).status).toBe(404);
    expect((await get(cookies.admin, '?member=not-an-id')).status).toBe(404);
    // Without `member`, an admin sees their own.
    const own = (await (await get(cookies.admin)).json()) as { items: { tool: string }[] };
    expect(own.items.map((i) => i.tool)).toEqual(['admin_tool']);
  });

  it('pages: limit and cursor walk the list without gaps or repeats; bad values are 400', async () => {
    const { get, cookies } = await history();
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 5; guard++) {
      const response = await get(cookies.member, `?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      const body = (await response.json()) as {
        items: { tool: string }[];
        nextCursor: string | null;
      };
      seen.push(...body.items.map((i) => i.tool));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(['tool_4', 'tool_3', 'tool_2', 'tool_1', 'tool_0']);
    // A time that does not exist is no cursor, however it is spelled: 400, not a database error.
    const forged = (stamp: string) =>
      Buffer.from(`${stamp}|${crypto.randomUUID()}`, 'utf8').toString('base64url');
    for (const query of [
      `?cursor=${forged('2026-02-30T10:00:00.000000Z')}`,
      `?cursor=${forged('0000-01-01T00:00:00.000000Z')}`,
      `?cursor=${forged('2026-12-24T24:00:00.000000Z')}`,
      '?limit=0',
      '?limit=101',
      '?limit=x',
      '?cursor=garbage',
      '?cursor=%25%25',
    ]) {
      expect((await get(cookies.member, query)).status, query).toBe(400);
    }
  });

  it('there is no history without a session', async () => {
    const { get, f, db } = await history();
    expect((await get(undefined)).status).toBe(401);
    const token = await makePersonalToken(db, f, { scopes: ['read'] });
    const createdApp = createAuthTestApp(db);
    const response = await createdApp.request(
      'GET',
      `/api/w/${f.workspaceId}/mcp/calls`,
      undefined,
      { headers: { authorization: `Bearer ${token.secret}` } },
    );
    expect(response.status).toBe(401);
  });

  it('listMcpCalls only reads the actor’s workspace', async () => {
    const { db, f } = await history();
    const second = await createWorkspaceFixture(db.orm);
    const actor = await actorOf(db, second.workspaceId, second.members.member.id);
    // A member of another workspace is no member here: the same 404 as any call history that is not theirs.
    const result = await listMcpCalls(db.orm, actor, { memberId: f.members.member.id });
    expect(result).toEqual({ ok: false, code: 'not_found', status: 404 });
    const own = successOf(await listMcpCalls(db.orm, actor, {}));
    expect(own.items).toEqual([]);
  });
});
