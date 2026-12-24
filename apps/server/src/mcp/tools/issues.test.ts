import type { Client } from '@modelcontextprotocol/client';
import { issue, issueActivity, issueLabel, teamMember } from '@torch/shared/db/schema';
import type { McpScope } from '@torch/shared/mcp-scopes';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createComment } from '../../comments/service.ts';
import { createProject } from '../../projects/service.ts';
import { createAuthTestApp } from '../../test/auth-app.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../../test/fixtures.ts';
import { actorOf, makeIssue, newLabel } from '../../test/issue-helpers.ts';
import { callTool, connectMcp, makeMcpToken } from '../../test/mcp.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/tools/issues.test] SKIPPED the issue tool tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

type Compact = {
  ref: string;
  id: string;
  title: string;
  state: string;
  stateType: string;
  priority: number;
  assignee: { id: string; name: string | null } | null;
  team: { key: string };
  updatedAt: string;
  url: string;
  description?: string;
  labels?: { id: string; name: string }[];
};
type Page = { items: Compact[]; nextCursor: string | null };
type Full = Compact & {
  description: string;
  labels: { id: string; name: string }[];
  project: { id: string; name: string } | null;
  dueDate: string | null;
  creator: { id: string; name: string | null };
  comments: { id: string; body: string; author: { id: string; name: string | null } }[];
  commentsCursor: string | null;
  relations: unknown[];
  links: unknown[];
};

describe.skipIf(!databaseUrl)('the issue tools', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db);
    const open = async (
      who: keyof WorkspaceFixture['members'],
      opts: { scopes?: McpScope[]; name?: string } = {},
    ) => {
      const secret = await makeMcpToken(db, {
        member: who,
        scopes: opts.scopes ?? ['read', 'write'],
        workspace: f,
        name: opts.name ?? 'Example client',
      });
      return connectMcp(t.app, secret);
    };
    return { db, f, t, open };
  }

  const ask = async (client: Client, tool: string, args: Record<string, unknown>) =>
    callTool(client, tool, args);

  it('issue_search finds by text and by filter, and pages with nextCursor', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const found = await makeIssue(db, f, f.teams.eng.id, 'Quokka report', {
        priority: 1,
        assigneeId: f.members.member.id,
      });
      await makeIssue(db, f, f.teams.eng.id, 'Something else');

      const byText = (await ask(client, 'issue_search', { q: 'quokka' })).data as Page;
      expect(byText.items.map((item) => item.id)).toEqual([found.id]);
      expect(byText.items[0]).toMatchObject({
        ref: `ENG-${found.number}`,
        title: 'Quokka report',
        priority: 1,
        team: { key: 'ENG' },
        url: `http://app.example.test/issues/ENG-${found.number}`,
        assignee: { id: f.members.member.id },
      });

      const byFilter = (
        await ask(client, 'issue_search', {
          filter: { priority: [1], assignee: ['me'], text: 'quokka' },
        })
      ).data as Page;
      expect(byFilter.items.map((item) => item.id)).toEqual([found.id]);
      // Without the text, every row that comes is as the filter says (other issues of the fixture match too).
      const wide = (
        await ask(client, 'issue_search', {
          filter: { priority: [1], assignee: ['me'] },
          limit: 100,
        })
      ).data as Page;
      expect(wide.items.map((item) => item.id)).toContain(found.id);
      for (const item of wide.items) {
        expect(item.priority).toBe(1);
        expect(item.assignee?.id).toBe(f.members.member.id);
      }

      // Pages: newest change first, no row twice, none missing.
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 20; guard++) {
        const page = (
          await ask(client, 'issue_search', { limit: 40, ...(cursor ? { cursor } : {}) })
        ).data as Page;
        seen.push(...page.items.map((item) => item.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const stored = await db.orm
        .select({ id: issue.id })
        .from(issue)
        .where(eq(issue.workspaceId, f.workspaceId));
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.length).toBe(stored.length);
    } finally {
      await client.close();
    }
  });

  it('compact results have no description, detail results do', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const label = await newLabel(db, f, 'bug');
      const row = await makeIssue(db, f, f.teams.eng.id, 'Detailed one', {
        description: 'The long text.',
        labelIds: [label.id],
        dueDate: '2026-12-31',
      });
      const compact = (await ask(client, 'issue_search', { q: 'Detailed one' })).data as Page;
      expect(compact.items[0]).not.toHaveProperty('description');
      expect(compact.items[0]).not.toHaveProperty('labels');
      const detailed = (await ask(client, 'issue_search', { q: 'Detailed one', detail: true }))
        .data as Page;
      expect(detailed.items[0]).toMatchObject({
        id: row.id,
        description: 'The long text.',
        labels: [{ id: label.id, name: 'bug' }],
        dueDate: '2026-12-31',
        project: null,
        cycle: null,
      });
    } finally {
      await client.close();
    }
  });

  it('issue_get returns the issue with its comments, and a commentsCursor past 20', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const row = await makeIssue(db, f, f.teams.eng.id, 'Talked about', { description: 'Text.' });
      const author = await actorOf(db, f, 'admin');
      for (let i = 1; i <= 25; i++) {
        const made = await createComment(db.orm, author, row.id, { body: `Comment ${i}` });
        if (!made.ok) throw new Error('comment setup');
      }
      const first = (await ask(client, 'issue_get', { ref: `ENG-${row.number}` })).data as Full;
      expect(first).toMatchObject({ id: row.id, description: 'Text.', title: 'Talked about' });
      expect(first.comments.map((c) => c.body)).toEqual(
        Array.from({ length: 20 }, (_, i) => `Comment ${i + 1}`),
      );
      expect(first.comments[0]?.author.id).toBe(f.members.admin.id);
      expect(first.commentsCursor).not.toBeNull();
      const rest = (
        await ask(client, 'issue_get', {
          ref: row.id,
          commentsCursor: first.commentsCursor as string,
        })
      ).data as Full;
      expect(rest.comments.map((c) => c.body)).toEqual(
        Array.from({ length: 5 }, (_, i) => `Comment ${i + 21}`),
      );
      expect(rest.commentsCursor).toBeNull();
    } finally {
      await client.close();
    }
  });

  it('issue_get answers not_found for what the person cannot see, and for what is not there', async () => {
    const { db, f, open } = await setup();
    const client = await open('admin');
    try {
      const secret = await makeIssue(db, f, f.teams.ops.id, 'Private matter', {}, 'member');
      for (const ref of [`OPS-${secret.number}`, secret.id, 'ENG-999999', 'nonsense', 'ENG-0']) {
        const answer = await ask(client, 'issue_get', { ref });
        expect(answer.isError, ref).toBe(true);
        expect(answer.data, ref).toEqual({ error: 'not_found', message: 'Not found.' });
      }
    } finally {
      await client.close();
    }
  });

  it("issue_create through MCP writes the activity with client mcp and the token's client name", async () => {
    const { db, f, open } = await setup();
    const client = await open('member', { name: 'Example client' });
    try {
      const label = await newLabel(db, f, 'Bug');
      const answer = await ask(client, 'issue_create', {
        team: 'eng',
        title: 'Made by a connected client',
        description: 'From the tool.',
        priority: 2,
        assignee: '@admin',
        labels: ['bug'],
        dueDate: '2026-12-31',
      });
      expect(answer.isError).toBe(false);
      const made = answer.data as Full;
      expect(made).toMatchObject({
        title: 'Made by a connected client',
        description: 'From the tool.',
        priority: 2,
        team: { key: 'ENG' },
        assignee: { id: f.members.admin.id },
        labels: [{ id: label.id, name: 'Bug' }],
        dueDate: '2026-12-31',
        state: expect.any(String),
        comments: [],
        commentsCursor: null,
      });
      const activity = await db.orm
        .select()
        .from(issueActivity)
        .where(eq(issueActivity.issueId, made.id));
      expect(activity.length).toBeGreaterThan(0);
      for (const row of activity) {
        expect(row.client).toBe('mcp');
        expect(row.clientName).toBe('Example client');
      }
      // Created by the person the token acts as.
      const [stored] = await db.orm.select().from(issue).where(eq(issue.id, made.id));
      expect(stored?.creatorId).toBe(f.members.member.id);
    } finally {
      await client.close();
    }
  });

  it('issue_create takes a state by name and refuses what does not resolve, naming the field', async () => {
    const { db, open } = await setup();
    const client = await open('member');
    try {
      const done = await ask(client, 'issue_create', {
        team: 'ENG',
        title: 'Finished',
        state: 'done',
      });
      expect(done.isError).toBe(false);
      expect((done.data as Full).stateType).toBe('completed');
      const cases: [Record<string, unknown>, string][] = [
        [{ state: 'No such state' }, 'state'],
        [{ assignee: '@nobody-here' }, 'assignee'],
        [{ assignee: 'someone@example.test' }, 'assignee'],
        [{ labels: ['no such label'] }, 'labels'],
        [{ project: crypto.randomUUID() }, 'project'],
        [{ cycle: crypto.randomUUID() }, 'cycle'],
      ];
      for (const [extra, field] of cases) {
        const answer = await ask(client, 'issue_create', {
          team: 'ENG',
          title: 'Refused',
          ...extra,
        });
        expect(answer.isError, field).toBe(true);
        const body = answer.data as { error: string; message: string };
        expect(body.error, field).toBe('invalid_input');
        expect(body.message, field).toContain(field);
      }
      // A team the person cannot see, and one that is not there: one answer.
      for (const team of ['OPS', 'ZZZ']) {
        const answer = await ask(await open('admin'), 'issue_create', { team, title: 'Nope' });
        expect(answer.data, team).toMatchObject({ error: 'not_found' });
      }
      const refused = await db.orm.select().from(issue).where(eq(issue.title, 'Refused'));
      expect(refused).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('the same idempotency_key twice makes one issue', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const args = { team: 'ENG', title: 'Once only', idempotency_key: 'retry-1' };
      const first = (await ask(client, 'issue_create', args)).data as Full;
      const second = (await ask(client, 'issue_create', args)).data as Full;
      expect(second.id).toBe(first.id);
      const rows = await db.orm
        .select()
        .from(issue)
        .where(and(eq(issue.workspaceId, f.workspaceId), eq(issue.title, 'Once only')));
      expect(rows).toHaveLength(1);
      // The same key with another body is the service's refusal, not a second issue.
      const clash = await ask(client, 'issue_create', { ...args, title: 'Another body' });
      expect(clash.isError).toBe(true);
      expect((clash.data as { error: string }).error).toBe('idempotency_key_reused');
    } finally {
      await client.close();
    }
  });

  it('issue_update with a state of another team is invalid_input', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const row = await makeIssue(db, f, f.teams.eng.id, 'Move me');
      const answer = await ask(client, 'issue_update', {
        ref: `ENG-${row.number}`,
        state: f.states.ops.started.id,
      });
      expect(answer.isError).toBe(true);
      expect(answer.data).toMatchObject({ error: 'invalid_input' });
      const [stored] = await db.orm.select().from(issue).where(eq(issue.id, row.id));
      expect(stored?.stateId).toBe(row.stateId);
      // Its own team's state, by name or by id, works.
      const ok = await ask(client, 'issue_update', { ref: row.id, state: 'In Progress' });
      expect(ok.isError, JSON.stringify(ok.data)).toBe(false);
      expect((ok.data as Full).stateType).toBe('started');
      const byId = await ask(client, 'issue_update', {
        ref: row.id,
        state: f.states.eng.completed.id,
      });
      expect((byId.data as Full).stateType).toBe('completed');
    } finally {
      await client.close();
    }
  });

  it('a field that is absent stays, null clears: tested apart', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const label = await newLabel(db, f, 'keep');
      const other = await newLabel(db, f, 'other');
      const row = await makeIssue(db, f, f.teams.eng.id, 'Full house', {
        description: 'Original text.',
        priority: 3,
        assigneeId: f.members.admin.id,
        dueDate: '2026-12-31',
        labelIds: [label.id, other.id],
      });
      const ref = `ENG-${row.number}`;

      // Only the title: everything else is as it was.
      const titled = (await ask(client, 'issue_update', { ref, title: 'New title' })).data as Full;
      expect(titled).toMatchObject({
        title: 'New title',
        description: 'Original text.',
        priority: 3,
        assignee: { id: f.members.admin.id },
        dueDate: '2026-12-31',
      });
      expect(titled.labels.map((l) => l.name).sort()).toEqual(['keep', 'other']);

      // null clears the assignee and nothing else.
      const noAssignee = (await ask(client, 'issue_update', { ref, assignee: null })).data as Full;
      expect(noAssignee.assignee).toBeNull();
      expect(noAssignee).toMatchObject({ dueDate: '2026-12-31', priority: 3 });
      expect(noAssignee.labels).toHaveLength(2);

      // null clears the due date and nothing else.
      const noDue = (await ask(client, 'issue_update', { ref, dueDate: null })).data as Full;
      expect(noDue.dueDate).toBeNull();
      expect(noDue.priority).toBe(3);

      // labels replaces the list: one label stays, the other goes; an empty list takes them all; absent leaves them.
      const oneLabel = (await ask(client, 'issue_update', { ref, labels: ['keep'] })).data as Full;
      expect(oneLabel.labels.map((l) => l.name)).toEqual(['keep']);
      const stillOne = (await ask(client, 'issue_update', { ref, priority: 1 })).data as Full;
      expect(stillOne.labels.map((l) => l.name)).toEqual(['keep']);
      const none = (await ask(client, 'issue_update', { ref, labels: [] })).data as Full;
      expect(none.labels).toEqual([]);
      const links = await db.orm.select().from(issueLabel).where(eq(issueLabel.issueId, row.id));
      expect(links).toEqual([]);

      // The same assignee again: set with a handle, then the person themselves.
      const set = (await ask(client, 'issue_update', { ref, assignee: 'me' })).data as Full;
      expect(set.assignee?.id).toBe(f.members.member.id);
      // An update with nothing in it is no update.
      const nothing = await ask(client, 'issue_update', { ref });
      expect(nothing.isError).toBe(true);
      expect(nothing.data).toMatchObject({ error: 'invalid_input' });
    } finally {
      await client.close();
    }
  });

  it('an answer that changes an issue is the answer of issue_get, field for field', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const row = await makeIssue(db, f, f.teams.eng.id, 'Same read');
      const updated = await ask(client, 'issue_update', { ref: `ENG-${row.number}`, priority: 2 });
      const read = await ask(client, 'issue_get', { ref: `ENG-${row.number}` });
      expect(updated.data).toEqual(read.data);
      const created = await ask(client, 'issue_create', {
        team: 'ENG',
        title: 'Same read, created',
      });
      const createdRead = await ask(client, 'issue_get', { ref: (created.data as Full).ref });
      expect(created.data).toEqual(createdRead.data);
    } finally {
      await client.close();
    }
  });

  it('comment_add adds a comment (and a reply), once per idempotency_key', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const row = await makeIssue(db, f, f.teams.eng.id, 'Please comment');
      const ref = `ENG-${row.number}`;
      const first = await ask(client, 'comment_add', {
        ref,
        body: 'First!',
        idempotency_key: 'c-1',
      });
      expect(first.isError, JSON.stringify(first.data)).toBe(false);
      const added = first.data as {
        issue: { ref: string };
        comment: { id: string; body: string; author: { id: string }; parentId: string | null };
      };
      expect(added.issue.ref).toBe(ref);
      expect(added.comment).toMatchObject({
        body: 'First!',
        author: { id: f.members.member.id },
        parentId: null,
      });
      const again = await ask(client, 'comment_add', {
        ref,
        body: 'First!',
        idempotency_key: 'c-1',
      });
      expect((again.data as typeof added).comment.id).toBe(added.comment.id);
      const reply = await ask(client, 'comment_add', {
        ref,
        body: 'Reply',
        parentId: added.comment.id,
      });
      expect((reply.data as typeof added).comment.parentId).toBe(added.comment.id);
      const read = (await ask(client, 'issue_get', { ref })).data as Full;
      expect(read.comments.map((c) => c.body)).toEqual(['First!', 'Reply']);
      // A blank comment never reaches the service: the client's own check refuses it.
      const empty = await client.callTool({ name: 'comment_add', arguments: { ref, body: '   ' } });
      expect(empty.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('comment_add on an issue of a private team the person is not in is not_found', async () => {
    const { db, f, open } = await setup();
    const client = await open('admin');
    try {
      const row = await makeIssue(db, f, f.teams.ops.id, 'Private talk', {}, 'member');
      for (const ref of [`OPS-${row.number}`, row.id]) {
        const answer = await ask(client, 'comment_add', { ref, body: 'Let me in' });
        expect(answer.data, ref).toEqual({ error: 'not_found', message: 'Not found.' });
      }
      // A member who left the team is out too.
      const member = await open('member');
      const before = await ask(member, 'comment_add', { ref: row.id, body: 'I am in' });
      expect(before.isError).toBe(false);
      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, f.teams.ops.id), eq(teamMember.memberId, f.members.member.id)),
        );
      const after = await ask(member, 'comment_add', { ref: row.id, body: 'I am out' });
      expect(after.data).toMatchObject({ error: 'not_found' });
      await member.close();
    } finally {
      await client.close();
    }
  });

  it('a read-only token does not see issue_create in tools/list and gets 403 insufficient_scope when calling it', async () => {
    const { db, f, t } = await setup();
    const secret = await makeMcpToken(db, { member: 'member', scopes: ['read'], workspace: f });
    const client = await connectMcp(t.app, secret);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      for (const hidden of ['issue_create', 'issue_update', 'comment_add']) {
        expect(names).not.toContain(hidden);
      }
      for (const shown of ['issue_search', 'issue_get', 'label_list', 'view_list', 'view_run']) {
        expect(names).toContain(shown);
      }
    } finally {
      await client.close();
    }
    const response = await t.app.fetch(
      new Request('http://app.example.test/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'issue_create', arguments: { team: 'ENG', title: 'Nope' } },
        }),
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'insufficient_scope' });
    const none = await db.orm.select().from(issue).where(eq(issue.title, 'Nope'));
    expect(none).toEqual([]);
  });

  it("a guest edits only what they made: issue_update on another person's issue is forbidden", async () => {
    const { db, f, open } = await setup();
    const client = await open('guest');
    try {
      const row = await makeIssue(db, f, f.teams.eng.id, "Not the guest's");
      const answer = await ask(client, 'issue_update', {
        ref: `ENG-${row.number}`,
        title: 'Mine now',
      });
      expect(answer.isError).toBe(true);
      expect(answer.data).toMatchObject({ error: 'forbidden' });
    } finally {
      await client.close();
    }
  });

  it("an issue in a project shows the project, to a person who sees one of the project's teams", async () => {
    const { db, f, open } = await setup();
    const admin = await open('admin');
    try {
      const made = await createProject(db.orm, await actorOf(db, f, 'owner', 'mcp'), {
        name: 'Spans both teams',
        teamIds: [f.teams.eng.id, f.teams.ops.id],
      });
      if (!made.ok) throw new Error('project setup');
      const row = await makeIssue(db, f, f.teams.eng.id, 'In a project', {
        projectId: made.value.id,
      });
      // The admin sees only the public team of the project, which is enough to see the project.
      const read = (await ask(admin, 'issue_get', { ref: row.id })).data as Full;
      expect(read.project).toEqual({ id: made.value.id, name: 'Spans both teams' });
      const listed = (await ask(admin, 'issue_search', { q: 'In a project', detail: true }))
        .data as Page & {
        items: { project: { name: string } | null }[];
      };
      expect(listed.items[0]?.project?.name).toBe('Spans both teams');
      // Cleared and set again through the tool.
      const cleared = (await ask(admin, 'issue_update', { ref: row.id, project: null }))
        .data as Full;
      expect(cleared.project).toBeNull();
      const set = (await ask(admin, 'issue_update', { ref: row.id, project: made.value.id }))
        .data as Full;
      expect(set.project?.id).toBe(made.value.id);
    } finally {
      await admin.close();
    }
  });

  it('a cursor given to issue_get or issue_search is untrusted text: a bad one is invalid_input', async () => {
    const { db, f, open } = await setup();
    const client = await open('member');
    try {
      const row = await makeIssue(db, f, f.teams.eng.id, 'Cursor target');
      const stamped = (u: string) =>
        Buffer.from(JSON.stringify({ v: 1, d: { u, i: crypto.randomUUID() } })).toString(
          'base64url',
        );
      const forged = (stamp: string) =>
        Buffer.from(`${stamp}|${crypto.randomUUID()}`, 'utf8').toString('base64url');
      for (const cursor of [
        'garbage',
        '%%',
        forged('2026-02-30T10:00:00.000000Z'),
        forged('0000-01-01T00:00:00.000000Z'),
      ]) {
        const read = await ask(client, 'issue_get', { ref: row.id, commentsCursor: cursor });
        expect(read.data, cursor).toMatchObject({ error: 'invalid_input' });
      }
      for (const cursor of [
        'garbage',
        stamped('2026-02-30T10:00:00.000000Z'),
        stamped('0000-01-01T00:00:00.000000Z'),
      ]) {
        const search = await ask(client, 'issue_search', { cursor });
        expect(search.data, cursor).toMatchObject({ error: 'invalid_input' });
      }
    } finally {
      await client.close();
    }
  });

  it('a name of a person the caller cannot see is not given: a guest gets the id of a creator outside their teams, not the name', async () => {
    const { db, f, open } = await setup();
    const guest = await open('guest');
    const member = await open('member');
    try {
      // The outsider is in no team: a guest cannot see them, a member can.
      const row = await makeIssue(db, f, f.teams.eng.id, 'Made by a stranger', {}, 'outsider');
      const seenByGuest = (await ask(guest, 'issue_get', { ref: row.id })).data as Full;
      expect(seenByGuest.creator).toEqual({ id: f.members.outsider.id, name: null });
      const seenByMember = (await ask(member, 'issue_get', { ref: row.id })).data as Full;
      expect(seenByMember.creator).toEqual({
        id: f.members.outsider.id,
        name: 'Outsider Example',
      });
    } finally {
      await guest.close();
      await member.close();
    }
  });

  it('issue_search can be limited to one team, and a team that is not visible is not_found', async () => {
    const { db, f, open } = await setup();
    const member = await open('member');
    const admin = await open('admin');
    try {
      const inOps = await makeIssue(db, f, f.teams.ops.id, 'Only in operations', {}, 'member');
      const found = (await ask(member, 'issue_search', { team: 'ops', limit: 100 })).data as Page;
      expect(found.items.length).toBeGreaterThan(0);
      for (const item of found.items) expect(item.team.key).toBe('OPS');
      expect(found.items.map((item) => item.id)).toContain(inOps.id);
      expect((await ask(admin, 'issue_search', { team: 'OPS' })).data).toMatchObject({
        error: 'not_found',
      });
      expect((await ask(admin, 'issue_search', { q: 'Only in operations' })).data).toMatchObject({
        items: [],
      });
    } finally {
      await member.close();
      await admin.close();
    }
  });
});
