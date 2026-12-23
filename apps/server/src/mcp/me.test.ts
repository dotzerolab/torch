import { describe, expect, it } from 'vitest';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { callTool, connectMcp, makeMcpToken } from '../test/mcp.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/me.test] SKIPPED the me tool tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

type Me = {
  member: { id: string; name: string; email: string; role: string };
  workspace: { id: string; name: string };
  teams: { id: string; key: string; name: string }[];
  scopes: string[];
  client: string;
};

describe.skipIf(!databaseUrl)('the me tool', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db);
    return { db, f, t };
  }

  it('me returns the person, workspace, visible teams, scopes and client name', async () => {
    const { db, f, t } = await setup();
    const secret = await makeMcpToken(db, {
      member: 'member',
      scopes: ['read', 'handoffs'],
      workspace: f,
      name: 'Laptop script',
    });
    const client = await connectMcp(t.app, secret);
    try {
      const { isError, data } = await callTool(client, 'me');
      const me = data as Me;
      expect(isError).toBe(false);
      expect(me.member).toMatchObject({ id: f.members.member.id, role: 'member' });
      expect(me.member.email).toContain('@example.test');
      expect(me.member.name).not.toBe('');
      expect(me.workspace.id).toBe(f.workspaceId);
      // The member is in the public team and the private one.
      expect(me.teams.map((team) => team.key).sort()).toEqual(['ENG', 'OPS']);
      expect(me.scopes).toEqual(['read', 'handoffs']);
      expect(me.client).toBe('Laptop script');
      // Exactly these fields: nothing of the token or of anybody else.
      expect(Object.keys(me).sort()).toEqual(['client', 'member', 'scopes', 'teams', 'workspace']);
      expect(Object.keys(me.member).sort()).toEqual(['email', 'id', 'name', 'role']);
    } finally {
      await client.close();
    }
  });

  it('a guest sees only their teams, and a person outside the private team does not see it', async () => {
    const { db, f, t } = await setup();
    for (const who of ['guest', 'admin'] as const) {
      const secret = await makeMcpToken(db, { member: who, scopes: ['read'], workspace: f });
      const client = await connectMcp(t.app, secret);
      try {
        const me = (await callTool(client, 'me')).data as Me;
        // The admin is in ENG only: the private OPS team is not theirs to see.
        expect(
          me.teams.map((team) => team.key),
          who,
        ).toEqual(['ENG']);
        expect(me.member.role).toBe(who);
      } finally {
        await client.close();
      }
    }
  });

  it('me works through the legacy path', async () => {
    const { db, f, t } = await setup();
    const secret = await makeMcpToken(db, { member: 'owner', scopes: ['read'], workspace: f });
    const client = await connectMcp(t.app, secret, { legacy: true });
    try {
      const { isError, data } = await callTool(client, 'me');
      expect(isError).toBe(false);
      expect((data as Me).member.id).toBe(f.members.owner.id);
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toContain('me');
    } finally {
      await client.close();
    }
  });

  it('a token with no read scope does not see me', async () => {
    const { db, f, t } = await setup();
    const secret = await makeMcpToken(db, { member: 'member', scopes: ['handoffs'], workspace: f });
    const client = await connectMcp(t.app, secret);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).not.toContain('me');
      await expect(client.callTool({ name: 'me', arguments: {} })).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
});
