// Test helpers for the MCP endpoint: a real SDK client wired to the app in memory (no socket), a call helper that
// reads a tool's answer, and a token maker. The secrets are generated at run time by `makePersonalToken`.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { McpScope } from '@torch/shared/mcp-scopes';
import type { Db } from '../db.ts';
import type { WorkspaceFixture } from './fixtures.ts';
import { makePersonalToken } from './member-tokens.ts';

const ORIGIN = 'http://app.example.test';
const MODERN = '2026-07-28';

type Fetching = { fetch(req: Request, env?: unknown): Response | Promise<Response> };

/**
 * A connected client. By default it speaks the current protocol (no handshake, one envelope per request); with
 * `legacy` it speaks the 2025 handshake (initialize, then calls) against the same endpoint.
 */
export async function connectMcp(
  app: Fetching,
  secret: string,
  opts: { legacy?: boolean; url?: string } = {},
): Promise<Client> {
  const client = new Client(
    { name: 'Example client', version: '1.0.0' },
    { versionNegotiation: { mode: opts.legacy ? 'legacy' : { pin: MODERN } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(opts.url ?? `${ORIGIN}/mcp`), {
    fetch: async (input, init) => app.fetch(new Request(input, init)),
    requestInit: { headers: { Authorization: `Bearer ${secret}` } },
  });
  await client.connect(transport);
  return client;
}

/** The answer of a tool: `isError`, and the data (`structuredContent`, or the JSON of the text block). */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: unknown }> {
  const result = await client.callTool({ name, arguments: args });
  const block = result.content.find((entry) => entry.type === 'text');
  const data =
    result.structuredContent ?? (block && block.type === 'text' ? JSON.parse(block.text) : null);
  return { isError: result.isError === true, data };
}

/** A personal token of a member of the fixture holding `scopes`; the secret is returned, never written down. */
export async function makeMcpToken(
  db: Db,
  opts: {
    member: keyof WorkspaceFixture['members'];
    scopes: McpScope[];
    workspace: WorkspaceFixture;
    name?: string;
  },
): Promise<string> {
  const made = await makePersonalToken(db, opts.workspace, {
    memberId: opts.workspace.members[opts.member].id,
    scopes: opts.scopes,
    name: opts.name,
  });
  return made.secret;
}
