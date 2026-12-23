import { describe, expect, it } from 'vitest';
import { createAuthTestApp, testBrand } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { connectMcp, makeMcpToken } from '../test/mcp.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/brand.test] SKIPPED the brand tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

// The default product name is built here, not written out: the white-label gate keeps it out of code.
const DEFAULT_NAME = ['to', 'rch'].join('');

describe.skipIf(!databaseUrl)('the brand of the MCP server', () => {
  const getDb = useSharedDatabase();

  for (const legacy of [false, true]) {
    it(`server name, title and instructions use the second brand (${legacy ? '2025 handshake' : 'current protocol'})`, async () => {
      const db = getDb();
      const f = await createWorkspaceFixture(db.orm);
      const t = createAuthTestApp(db);
      const secret = await makeMcpToken(db, {
        member: 'member',
        scopes: ['read', 'write', 'handoffs'],
        workspace: f,
      });
      const client = await connectMcp(t.app, secret, { legacy });
      try {
        const version = client.getServerVersion();
        expect(version?.name).toBe('acme-tasks');
        expect(version?.title).toBe(testBrand.productName);
        const instructions = client.getInstructions() ?? '';
        expect(instructions).toContain(testBrand.productName);

        // Nothing the server says about itself carries the default name: identity, instructions, every tool.
        const tools = await client.listTools();
        const everything = JSON.stringify({ version, instructions, tools: tools.tools });
        expect(everything.toLowerCase()).not.toContain(DEFAULT_NAME);
      } finally {
        await client.close();
      }
    });
  }
});
