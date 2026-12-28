// A list shows the start of a long text with a mark. Written back, that start would replace the whole text, so no tool
// that writes takes a text with the mark, and nothing runs.
import type { Client } from '@modelcontextprotocol/client';
import { CATALOGUE } from '@torch/mcp';
import { comment, handoff, issue, projectUpdate } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeStorage } from '../files/fake-storage.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { callTool, connectMcp } from '../test/mcp.ts';
import { type McpWorld, seedMcpWorld } from '../test/mcp-fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/cut-write-back.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('a text that was cut in a list is never written back', () => {
  const getDb = useSharedDatabase();
  let world: McpWorld;
  let client: Client;

  beforeAll(async () => {
    world = await seedMcpWorld(getDb());
    const app = createAuthTestApp(getDb(), { files: createFakeStorage() }).app;
    client = await connectMcp(app, world.people.member.secret);
  });
  afterAll(async () => {
    await client?.close();
  });

  const SAYS = 'This text was cut in a list: read the whole one with issue_get first.';
  const cut = `The start of a text${'… [cut: issue_get has the whole text]'}`;
  const writers: [string, () => Record<string, unknown>][] = [
    ['issue_create', () => ({ team: 'eng', title: 'Made from a cut', description: cut })],
    ['issue_update', () => ({ ref: world.issues.public.id, description: cut })],
    ['comment_add', () => ({ ref: world.issues.public.id, body: cut })],
    ['handoff_send', () => ({ to: [world.people.owner.memberId], title: 'A cut', body: cut })],
    [
      'project_update_post',
      () => ({ project: world.projects.public.id, health: 'on_track', body: cut }),
    ],
  ];
  const counted = async () => {
    const { orm } = getDb();
    const [stored] = await orm
      .select({ description: issue.description })
      .from(issue)
      .where(eq(issue.id, world.issues.public.id));
    return {
      issues: (await orm.select({ id: issue.id }).from(issue)).length,
      comments: (await orm.select({ id: comment.id }).from(comment)).length,
      handoffs: (await orm.select({ id: handoff.id }).from(handoff)).length,
      updates: (await orm.select({ id: projectUpdate.id }).from(projectUpdate)).length,
      description: stored?.description,
    };
  };

  it('the tools above are the ones that take a text to store', () => {
    const taking = CATALOGUE.filter(
      (tool) =>
        !tool.hints.readOnlyHint &&
        Object.keys(tool.input.shape).some((name) => name === 'body' || name === 'description'),
    );
    expect(writers.map(([tool]) => tool).sort()).toEqual(taking.map((t) => t.name).sort());
  });

  for (const [tool, args] of writers) {
    it(`${tool} refuses it, and nothing is written`, async () => {
      const before = await counted();
      const answer = await callTool(client, tool, args());
      expect(answer).toEqual({
        isError: true,
        data: { error: 'invalid_input', message: SAYS },
      });
      expect(await counted()).toEqual(before);
    });
  }

  it('any text of a write is looked at, a title too, and the mark of the other tools', async () => {
    const answer = await callTool(client, 'issue_update', {
      ref: world.issues.public.id,
      title: `Old title… [cut: handoff_get has the whole text]`,
    });
    expect(answer.data).toEqual({
      error: 'invalid_input',
      message: 'This text was cut in a list: read the whole one with handoff_get first.',
    });
  });

  it('a search for the mark is not a write and runs', async () => {
    const found = await callTool(client, 'issue_search', {
      q: '… [cut: issue_get has the whole text]',
    });
    expect(found.isError).toBe(false);
  });
});
