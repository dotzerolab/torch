// Who may call which tool on what (a token must never show or change more than the same person could in the app). Every row of the matrix is called as every person; the
// ones named in `allowed` get an answer, everybody else gets `not_found` (an object they cannot see) or `forbidden` (one
// they see and may not change), and an answer that carries no data.
import type { Client } from '@modelcontextprotocol/client';
import { CATALOGUE, SPEC_TOOL_NAMES } from '@torch/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeStorage } from '../files/fake-storage.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { callTool, connectMcp, credentialsIn } from '../test/mcp.ts';
import { type McpWorld, PEOPLE, type PersonKey, seedMcpWorld } from '../test/mcp-fixtures.ts';
import { MATRIX_GROUPS, MCP_MATRIX } from '../test/mcp-matrix/index.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/matrix.test] SKIPPED the tool matrix: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

describe('the matrix is complete', () => {
  const rowTools = new Set(MCP_MATRIX.map((row) => row.tool));

  it('every tool of the catalogue has a row; no group is on a skip list any more', () => {
    for (const def of CATALOGUE) {
      expect(rowTools.has(def.name), `no matrix row for ${def.name}`).toBe(true);
    }
    // The skip list is gone from the type; a group that brings a `todo` back is refused here too.
    for (const group of MATRIX_GROUPS) {
      expect('todo' in group, `${group.name} is on a skip list`).toBe(false);
    }
  });

  it('the groups name exactly the tools of the specification, each once', () => {
    const named = MATRIX_GROUPS.flatMap((group) => group.tools);
    expect(new Set(named).size).toBe(named.length);
    expect([...named].sort()).toEqual([...SPEC_TOOL_NAMES].sort());
  });

  it('every group has a row for each of its tools, and no row names a tool of another group', () => {
    for (const group of MATRIX_GROUPS) {
      const covered = new Set(group.rows.map((row) => row.tool));
      for (const row of group.rows)
        expect(group.tools, `${row.tool} is no tool of ${group.name}`).toContain(row.tool);
      for (const tool of group.tools)
        expect(covered.has(tool), `${group.name}: ${tool}`).toBe(true);
    }
  });
});

describe.skipIf(!databaseUrl)('who may call which tool on what', () => {
  const getDb = useSharedDatabase();
  let world: McpWorld;
  let app: ReturnType<typeof createAuthTestApp>['app'];
  const clients = new Map<PersonKey, Client>();
  /** The tools that answered somebody with data: what the last test of the matrix has looked through. */
  const answered = new Set<string>();

  beforeAll(async () => {
    const db = getDb();
    world = await seedMcpWorld(db);
    app = createAuthTestApp(db, { files: createFakeStorage() }).app;
    for (const person of PEOPLE) {
      clients.set(person, await connectMcp(app, world.people[person].secret));
    }
  });
  afterAll(async () => {
    await Promise.all([...clients.values()].map((client) => client.close()));
  });

  for (const row of MCP_MATRIX) {
    it(`${row.tool} on ${row.target}`, async () => {
      for (const person of PEOPLE) {
        const client = clients.get(person) as Client;
        const answer = await callTool(client, row.tool, row.args(world));
        if (row.allowed.includes(person)) {
          expect(answer.isError, `${person} should be let in: ${JSON.stringify(answer.data)}`).toBe(
            false,
          );
          row.check?.(person, answer.data, world);
          expect(credentialsIn(answer.data), `${row.tool} for ${person}`).toEqual([]);
          answered.add(row.tool);
          continue;
        }
        const expected = row.deniedFor?.[person] ?? row.denied ?? 'not_found';
        expect(answer.isError, `${person} should be refused`).toBe(true);
        const body = answer.data as Record<string, unknown>;
        expect(body.error, `${person}: ${JSON.stringify(body)}`).toBe(expected);
        // Never data: the code and a fixed message, nothing else, and none of the text only some people may read.
        expect(Object.keys(body).sort(), `${person} got more than a refusal`).toEqual([
          'error',
          'message',
        ]);
        const text = JSON.stringify(body);
        for (const secret of world.secrets) expect(text).not.toContain(secret);
      }
    });
  }

  // Runs after the rows. A file to read does not exist in this world: the network test reads a real one.
  it('no result held a credential, and every tool but handoff_read_file gave one', () => {
    expect([...answered].sort()).toEqual(
      SPEC_TOOL_NAMES.filter((name) => name !== 'handoff_read_file').sort(),
    );
  });

  it('the world itself: the first workspace and the second share nothing', () => {
    expect(world.people.stranger.workspaceId).toBe(world.w2.workspaceId);
    expect(world.people.owner.workspaceId).toBe(world.w1.workspaceId);
    expect(world.teams.other.workspaceId).toBe(world.w2.workspaceId);
  });
});
