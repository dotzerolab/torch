import { randomBytes } from 'node:crypto';
import { defineTool } from '@torch/mcp';
import { mcpCall, memberToken } from '@torch/shared/db/schema';
import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readHandoffLimits } from '../handoffs/files/limits.ts';
import { WRITES_PER_MINUTE } from '../issues/http.ts';
import { SEARCHES_PER_MINUTE } from '../search/routes.ts';
import { testBrand } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { callTool, connectMcp } from '../test/mcp.ts';
import { makePersonalToken } from '../test/member-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { SCANNING_TOOLS } from './budget.ts';
import { type BoundTool, bindTool } from './context.ts';
import { createMcpRoutes } from './route.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/budget.test] SKIPPED the budget tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

const hints = (readOnlyHint: boolean) => ({
  readOnlyHint,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const probe = (name: string, scope: 'read' | 'write', readOnly: boolean) =>
  defineTool({
    name,
    title: name,
    description: 'A tool of the budget tests.',
    scope,
    hints: hints(readOnly),
    input: z.object({}),
    output: z.object({ ran: z.number() }),
  });

describe.skipIf(!databaseUrl)('the budgets of the tools', () => {
  const getDb = useSharedDatabase();

  beforeEach(() => {
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation(() => undefined);
    }
  });
  afterEach(() => vi.restoreAllMocks());

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const clock = { current: new Date() };
    const ran = { write: 0, scan: 0, read: 0 };
    const tools: BoundTool[] = [
      bindTool(probe('probe_write', 'write', false), async () => ({
        ok: true,
        data: { ran: ++ran.write },
      })),
      // Named as the budget names it: the scanning tools are marked by name, in one place.
      bindTool(probe('issue_search', 'read', true), async () => ({
        ok: true,
        data: { ran: ++ran.scan },
      })),
      bindTool(probe('probe_read', 'read', true), async () => ({
        ok: true,
        data: { ran: ++ran.read },
      })),
    ];
    const app = new Hono().route(
      '/',
      createMcpRoutes({
        orm: db.orm,
        config: { enabled: true, signingKey: new Uint8Array(randomBytes(32)), allowedOrigins: [] },
        appUrl: 'http://app.example.test',
        brand: testBrand,
        storage: undefined,
        handoffLimits: readHandoffLimits({}),
        tools,
        now: () => new Date(clock.current),
      }),
    );
    // Tokens carry the highest per-token limit, so only the budget of the person can refuse a call here.
    const token = async (member: 'member' | 'admin' = 'member') => {
      const made = await makePersonalToken(db, f, {
        memberId: f.members[member].id,
        scopes: ['read', 'write'],
      });
      await db.orm
        .update(memberToken)
        .set({ rateLimitPerMinute: 6000 })
        .where(eq(memberToken.id, made.tokenId));
      return made.secret;
    };
    const rows = () =>
      db.orm
        .select()
        .from(mcpCall)
        .where(eq(mcpCall.workspaceId, f.workspaceId))
        .orderBy(asc(mcpCall.createdAt), asc(mcpCall.id));
    return { app, clock, ran, token, rows };
  }

  async function many(app: Hono, secret: string, tool: string, count: number) {
    const client = await connectMcp(app, secret);
    try {
      let last: Awaited<ReturnType<typeof callTool>> | undefined;
      for (let i = 0; i < count; i++) last = await callTool(client, tool);
      return last as Awaited<ReturnType<typeof callTool>>;
    } finally {
      await client.close();
    }
  }

  it('the write budget is the number the app uses, the scan budget the number the search uses', () => {
    expect(WRITES_PER_MINUTE).toBe(60);
    expect(SEARCHES_PER_MINUTE).toBe(120);
    expect([...SCANNING_TOOLS].sort()).toEqual(['issue_search', 'view_run']);
  });

  it('the write after the budget is rate_limited with retryAfterSeconds, is not run and is logged', async () => {
    const { app, ran, token, rows } = await setup();
    const secret = await token();
    const answer = await many(app, secret, 'probe_write', WRITES_PER_MINUTE + 1);
    expect(ran.write).toBe(WRITES_PER_MINUTE);
    expect(answer.isError).toBe(true);
    const body = answer.data as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe('rate_limited');
    expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(60);
    const all = await rows();
    expect(all.filter((row) => row.outcome === 'ok')).toHaveLength(WRITES_PER_MINUTE);
    expect(all.filter((row) => row.outcome === 'rate_limited').map((row) => row.tool)).toEqual([
      'probe_write',
    ]);
  });

  it('the budget belongs to the person: twenty tokens of one person share it, another person has their own', async () => {
    const { app, ran, token } = await setup();
    const first = await token('member');
    const second = await token('member');
    await many(app, first, 'probe_write', WRITES_PER_MINUTE);
    const refused = await many(app, second, 'probe_write', 1);
    expect(refused.isError).toBe(true);
    expect((refused.data as { error: string }).error).toBe('rate_limited');
    expect(ran.write).toBe(WRITES_PER_MINUTE);

    const other = await many(app, await token('admin'), 'probe_write', 1);
    expect(other.isError).toBe(false);
  });

  it('plain reads are not counted; a search counts against the search number, not the write number', async () => {
    const { app, ran, token } = await setup();
    const secret = await token();
    expect((await many(app, secret, 'probe_read', WRITES_PER_MINUTE + 10)).isError).toBe(false);
    expect(ran.read).toBe(WRITES_PER_MINUTE + 10);

    const searched = await many(app, secret, 'issue_search', SEARCHES_PER_MINUTE);
    expect(searched.isError).toBe(false);
    const over = await many(app, secret, 'issue_search', 1);
    expect(over.isError).toBe(true);
    expect((over.data as { error: string }).error).toBe('rate_limited');
    expect(ran.scan).toBe(SEARCHES_PER_MINUTE);
    // Searching used none of the writes.
    expect((await many(app, secret, 'probe_write', 1)).isError).toBe(false);
  });

  it('the budget opens again when the minute has passed', async () => {
    const { app, clock, token } = await setup();
    const secret = await token();
    expect((await many(app, secret, 'probe_write', WRITES_PER_MINUTE + 1)).isError).toBe(true);
    clock.current = new Date(clock.current.getTime() + 61_000);
    expect((await many(app, secret, 'probe_write', 1)).isError).toBe(false);
  });
});
