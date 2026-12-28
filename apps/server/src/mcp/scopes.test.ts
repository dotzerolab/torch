// The two walls around every tool, one tool at a time. A token without the scope of a tool is refused at the door and
// does not see the tool. A person of another workspace who names an object of this one, in any argument that takes an
// object, is answered exactly as if the name were made up.
import type { Client } from '@modelcontextprotocol/client';
import { CATALOGUE, SPEC_TOOL_NAMES, type SpecToolName } from '@torch/mcp';
import { mcpCall } from '@torch/shared/db/schema';
import type { McpScope } from '@torch/shared/mcp-scopes';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeStorage } from '../files/fake-storage.ts';
import { releaseDue } from '../handoffs/release.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { callTool, connectMcp, credentialsIn, makeMcpToken } from '../test/mcp.ts';
import { type McpWorld, seedMcpWorld } from '../test/mcp-fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/scopes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

const SCOPES: readonly McpScope[] = ['read', 'write', 'handoffs'];

describe('the credential finder itself', () => {
  it('finds a banned field and a credential at any depth, and nothing in a plain answer', () => {
    const made = `trchp_${'a'.repeat(43)}`;
    expect(credentialsIn({ items: [{ Token: 1 }, { note: made }] })).toEqual([
      '$.items.0.Token',
      '$.items.1.note',
    ]);
    expect(credentialsIn({ items: [{ title: 'Rotate the token', tokenName: 'CI' }] })).toEqual([]);
  });
});

describe.skipIf(!databaseUrl)('the walls around every tool', () => {
  const getDb = useSharedDatabase();
  const storage = createFakeStorage();
  let world: McpWorld;
  let t: ReturnType<typeof createAuthTestApp>;
  const clients: Client[] = [];

  beforeAll(async () => {
    world = await seedMcpWorld(getDb());
    t = createAuthTestApp(getDb(), { files: storage });
  });
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.close()));
  });

  async function connect(secret: string) {
    const client = await connectMcp(t.app, secret);
    clients.push(client);
    return client;
  }

  describe('a token without the scope of a tool', () => {
    const tokens = new Map<McpScope, string>();
    beforeAll(async () => {
      for (const missing of SCOPES) {
        tokens.set(
          missing,
          await makeMcpToken(getDb(), {
            member: 'owner',
            scopes: SCOPES.filter((scope) => scope !== missing),
            workspace: world.w1,
            name: `Without ${missing}`,
          }),
        );
      }
    });

    for (const missing of SCOPES) {
      it(`without ${missing}: tools/list holds the other tools and none of these`, async () => {
        const client = await connect(tokens.get(missing) as string);
        const listed = (await client.listTools()).tools.map((tool) => tool.name).sort();
        expect(listed).toEqual(
          CATALOGUE.filter((tool) => tool.scope !== missing)
            .map((tool) => tool.name)
            .sort(),
        );
      });
    }

    for (const def of CATALOGUE) {
      it(`${def.name} is refused with 403 insufficient_scope`, async () => {
        const answer = await t.request(
          'POST',
          '/mcp',
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: def.name, arguments: {} },
          },
          {
            origin: null,
            headers: {
              authorization: `Bearer ${tokens.get(def.scope)}`,
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': '2025-06-18',
            },
          },
        );
        expect(answer.status).toBe(403);
        expect(answer.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
        expect(await answer.json()).toMatchObject({ error: 'insufficient_scope' });
        // Logged as refused: the tool did not run.
        const rows = await getDb()
          .orm.select({ outcome: mcpCall.outcome })
          .from(mcpCall)
          .where(and(eq(mcpCall.workspaceId, world.w1.workspaceId), eq(mcpCall.tool, def.name)));
        expect(rows.map((row) => row.outcome)).toEqual(['refused']);
      });
    }
  });

  describe('a person of another workspace', () => {
    type Probe = (id: string) => Record<string, unknown>;
    type Named = { arg: string; object: () => string; args: Probe };
    /** What the other workspace makes for itself, so a probe can name one foreign thing inside a call of their own. */
    const own = { team: '', issue: '', handoff: '' };
    let file = '';
    let stranger: Client;

    beforeAll(async () => {
      const db = getDb();
      stranger = await connect(world.people.stranger.secret);
      const member = await connect(world.people.member.secret);
      const release = () => releaseDue(db.orm, { now: () => new Date(Date.now() + 61_000) });
      // A file of the first workspace that two of its people can read.
      const staged = (await callTool(member, 'attachment_upload_url', { path: 'w1.txt', size: 5 }))
        .data as { fileId: string; upload: { fields: Record<string, string> } };
      storage.put(
        staged.upload.fields.key ?? '',
        new TextEncoder().encode('w1 co'),
        'application/octet-stream',
      );
      const made = await callTool(member, 'handoff_send', {
        to: [world.people.admin.memberId],
        title: 'With a file',
        body: 'text',
        attachments: [staged.fileId],
      });
      expect(made.isError, JSON.stringify(made.data)).toBe(false);
      file = staged.fileId;

      own.team = world.teams.other.id;
      own.issue = world.issues.other.id;
      const sent = await callTool(stranger, 'handoff_send', {
        to: [world.w2.members.owner.id],
        title: 'Their own',
        body: 'text',
      });
      own.handoff = (sent.data as { handoff: { id: string } }).handoff.id;
      await release();
    });

    const teamOf = () => world.teams.public.id;
    const byArg = (
      arg: string,
      object: () => string,
      more: Record<string, unknown> = {},
    ): Named => ({
      arg,
      object,
      args: (id) => ({ ...more, [arg]: id }),
    });
    const issueNew = (arg: string, object: () => string, many = false): Named => ({
      arg,
      object,
      args: (id) => ({ team: own.team, title: 'Probe', [arg]: many ? [id] : id }),
    });
    const issueOf = (arg: string, object: () => string, many = false): Named => ({
      arg,
      object,
      args: (id) => ({ ref: own.issue, [arg]: many ? [id] : id }),
    });
    const sending = (arg: string, object: () => string, many = false): Named => ({
      arg,
      object,
      args: (id) => ({
        to: [world.w2.members.owner.id],
        title: 'Probe',
        body: 'text',
        [arg]: many ? [id] : id,
      }),
    });
    const onHandoff = (more: Record<string, unknown> = {}) =>
      byArg('handoff', () => world.handoff.id, more);

    /**
     * Every tool of the specification, with each of its arguments that names an object. An empty list: the tool takes no
     * object, and its answer must hold nothing of the first workspace. (The `project` of a handoff is not in the list:
     * it is a word the sender writes, not a reference to a project.)
     */
    const NAMES: Record<SpecToolName, Named[]> = {
      me: [],
      team_list: [],
      team_load: [],
      handoff_report: [],
      handoff_inbox: [],
      handoff_sent: [],
      inbox_list: [],
      attachment_upload_url: [],
      issue_search: [byArg('team', teamOf)],
      issue_get: [byArg('ref', () => world.issues.public.id)],
      issue_create: [
        byArg('team', teamOf, { title: 'Probe' }),
        issueNew('assignee', () => world.people.member.memberId),
        issueNew('labels', () => world.labels.public.id, true),
        issueNew('project', () => world.projects.public.id),
        issueNew('cycle', () => world.cycles.public.id),
      ],
      issue_update: [
        byArg('ref', () => world.issues.public.id, { title: 'Probe' }),
        issueOf('assignee', () => world.people.member.memberId),
        issueOf('labels', () => world.labels.public.id, true),
        issueOf('project', () => world.projects.public.id),
        issueOf('cycle', () => world.cycles.public.id),
      ],
      comment_add: [byArg('ref', () => world.issues.public.id, { body: 'Probe' })],
      label_list: [byArg('team', teamOf)],
      view_list: [byArg('team', teamOf)],
      view_run: [byArg('view', () => world.views.shared)],
      project_list: [byArg('team', teamOf)],
      project_get: [byArg('project', () => world.projects.public.id)],
      project_update_post: [
        byArg('project', () => world.projects.public.id, { health: 'on_track', body: 'Probe' }),
      ],
      cycle_list: [byArg('team', teamOf)],
      cycle_get: [byArg('cycle', () => world.cycles.public.id)],
      handoff_send: [
        {
          arg: 'to',
          object: () => world.people.member.memberId,
          args: (id) => ({ to: [id], title: 'Probe', body: 'text' }),
        },
        sending('issue', () => world.issues.public.id),
        sending('replyTo', () => world.handoff.id),
        sending('attachments', () => file, true),
      ],
      handoff_get: [onHandoff()],
      handoff_set_status: [onHandoff({ status: 'working' })],
      handoff_cancel: [onHandoff()],
      handoff_nudge: [
        onHandoff(),
        {
          arg: 'recipient',
          object: () => world.people.admin.memberId,
          args: (id) => ({ handoff: own.handoff, recipient: id }),
        },
      ],
      handoff_close_for: [
        onHandoff(),
        {
          arg: 'recipients',
          object: () => world.people.admin.memberId,
          args: (id) => ({ handoff: own.handoff, recipients: [id] }),
        },
      ],
      handoff_read_file: [byArg('file', () => file)],
    };

    it('the list above names the tools of the specification', () => {
      expect(Object.keys(NAMES).sort()).toEqual([...SPEC_TOOL_NAMES].sort());
    });

    for (const [tool, named] of Object.entries(NAMES)) {
      if (named.length === 0) {
        it(`${tool}: the answer holds nothing of the first workspace`, async () => {
          const args = tool === 'attachment_upload_url' ? { path: 'a.txt', size: 1 } : {};
          const answer = await callTool(stranger, tool, args);
          expect(answer.isError, JSON.stringify(answer.data)).toBe(false);
          const text = JSON.stringify(answer.data);
          // The fixture's secrets of the first workspace: the ones of the caller's own workspace are theirs to read.
          const theirs = world.secrets.filter((secret) => !/other/i.test(secret));
          expect(theirs.length).toBeGreaterThan(5);
          for (const secret of theirs) expect(text).not.toContain(secret);
          expect(text).not.toContain(world.w1.workspaceId);
          for (const person of Object.values(world.w1.members)) {
            expect(text).not.toContain(person.id);
          }
        });
        continue;
      }
      for (const probe of named) {
        it(`${tool}: a foreign ${probe.arg} is answered like a made-up one`, async () => {
          const foreign = await callTool(stranger, tool, probe.args(probe.object()));
          const madeUp = await callTool(stranger, tool, probe.args(crypto.randomUUID()));
          expect(foreign.isError, JSON.stringify(foreign.data)).toBe(true);
          // An object nobody gave you is not found; a value that is no good for the field is named as such.
          expect([
            'not_found',
            'forbidden',
            'invalid_input',
            'invalid_recipient',
            'invalid_attachment',
          ]).toContain((foreign.data as { error: string }).error);
          expect(foreign.data).toEqual(madeUp.data);
        });
      }
    }
  });
});
