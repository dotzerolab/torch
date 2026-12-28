// Arguments that do not fit a tool's schema come back in the shape of every other refusal, naming the fields, saying why
// when the schema alone says why, and never repeating what was sent; the schema a client reads is the one of the
// catalogue.
import type { Client } from '@modelcontextprotocol/client';
import { CATALOGUE } from '@torch/mcp';
import { mcpCall } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createAuthTestApp } from '../test/auth-app.ts';
import { callTool, connectMcp } from '../test/mcp.ts';
import { type McpWorld, seedMcpWorld } from '../test/mcp-fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { RefusedArguments, refusingInShape } from './refused-arguments.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/refused-arguments.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

const SENT = 'sent-value-marker';

/** The message of a refusal of `value` by `schema`, or null when the value passes. */
async function refusal(schema: z.ZodObject, value: unknown): Promise<string | null> {
  const checked = await refusingInShape(schema)['~standard'].validate(value);
  const passed = (checked as { value: unknown }).value;
  return passed instanceof RefusedArguments ? passed.message : null;
}

describe('what a refusal says', () => {
  it('gives the reason the schema has for a type, a bound, a word of a list and a shape', async () => {
    const schema = z.object({
      text: z.string(),
      most: z.number().max(100),
      least: z.string().min(3),
      word: z.enum(['one', 'two']),
      day: z.string().regex(/^\d{4}$/),
    });
    expect(await refusal(schema, { text: 1, most: 101, least: 'a', word: 'x', day: 'x' })).toBe(
      'These arguments are not valid: text (Invalid input: expected string, received number), ' +
        'most (Too big: expected number to be <=100), ' +
        'least (Too small: expected string to have >=3 characters), ' +
        'word (Invalid option: expected one of "one"|"two"), ' +
        'day (Invalid string: must match pattern /^\\d{4}$/).',
    );
  });

  it('names the field alone for a key nobody knows and for a check of our own, which may repeat input', async () => {
    const schema = z.object({
      closed: z.strictObject({ known: z.string().optional() }),
      checked: z.string().superRefine((value, ctx) => {
        ctx.addIssue({ code: 'custom', message: `bad value ${value}` });
      }),
    });
    expect(await refusal(schema, { closed: { [SENT]: 1 }, checked: SENT })).toBe(
      'These arguments are not valid: closed, checked.',
    );
  });

  // Every argument of every tool, given the marker in each way a client could send it wrongly.
  const variants: [string, unknown][] = [
    ['as it is', SENT],
    ['far too long', SENT.repeat(10_000)],
    ['in a list', [SENT]],
    ['as a key', { [SENT]: SENT }],
    ['in a list under a key', { state: [SENT.repeat(10_000)], priority: [SENT], [SENT]: [] }],
  ];
  for (const def of CATALOGUE) {
    it(`${def.name}: no refusal repeats what was sent, whatever argument it was sent in`, async () => {
      for (const name of Object.keys(def.input.shape)) {
        let refused = 0;
        for (const [how, value] of variants) {
          const message = await refusal(def.input, { [name]: value });
          if (message === null) continue;
          refused += 1;
          expect(message, `${name} ${how}`).not.toContain(SENT);
        }
        expect(refused, `${name} was never refused`).toBeGreaterThan(0);
      }
    });
  }
});

describe.skipIf(!databaseUrl)('refused arguments', () => {
  const getDb = useSharedDatabase();
  let world: McpWorld;
  let client: Client;

  beforeAll(async () => {
    world = await seedMcpWorld(getDb());
    client = await connectMcp(createAuthTestApp(getDb()).app, world.people.member.secret);
  });
  afterAll(async () => {
    await client?.close();
  });

  const cases: [string, string, Record<string, unknown>, string][] = [
    [
      'a value out of range',
      'issue_search',
      { limit: 1000, q: SENT },
      'limit (Too big: expected number to be <=100)',
    ],
    [
      'two wrong fields',
      'issue_search',
      { limit: SENT, team: 7 },
      'team (Invalid input: expected string, received number), ' +
        'limit (Invalid input: expected number, received string)',
    ],
    [
      'a field that is missing',
      'issue_get',
      {},
      'ref (Invalid input: expected string, received undefined)',
    ],
    [
      'a value that is not one of the words',
      'cycle_list',
      { team: 'eng', scope: SENT },
      'scope (Invalid option: expected one of "current"|"upcoming"|"past"|"all")',
    ],
  ];
  for (const [what, tool, args, fields] of cases) {
    it(`${what}: invalid_input naming the field and why, nothing of what was sent`, async () => {
      const answer = await callTool(client, tool, args);
      expect(answer.isError).toBe(true);
      expect(answer.data).toEqual({
        error: 'invalid_input',
        message: `These arguments are not valid: ${fields}.`,
      });
    });
  }

  it('a refused call is written once in the call log', async () => {
    await callTool(client, 'label_list', { team: 7 });
    const rows = await getDb()
      .orm.select({ outcome: mcpCall.outcome })
      .from(mcpCall)
      .where(and(eq(mcpCall.workspaceId, world.w1.workspaceId), eq(mcpCall.tool, 'label_list')));
    expect(rows.map((row) => row.outcome)).toEqual(['tool_error']);
  });

  it('every tool is listed with the input schema of the catalogue', async () => {
    const listed = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    for (const def of CATALOGUE) {
      const wanted = z.toJSONSchema(def.input, { io: 'input', target: 'draft-2020-12' });
      expect(listed.get(def.name)?.inputSchema, def.name).toEqual(wanted);
    }
  });
});
