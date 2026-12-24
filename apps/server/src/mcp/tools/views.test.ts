import { issue, issueLabel, teamMember, workflowState } from '@torch/shared/db/schema';
import { DEFAULT_DISPLAY, type ViewFilter } from '@torch/shared/views';
import { compileFilter } from '@torch/shared/views-match';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createAuthTestApp } from '../../test/auth-app.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../../test/fixtures.ts';
import { actorOf, makeIssue, newLabel } from '../../test/issue-helpers.ts';
import { callTool, connectMcp, makeMcpToken } from '../../test/mcp.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { createView } from '../../views/service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/tools/views.test] SKIPPED the view and label tool tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

type Item = { id: string; ref: string };
type Page = { items: Item[]; nextCursor: string | null };

describe.skipIf(!databaseUrl)('the view and label tools', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db);
    const open = async (who: keyof WorkspaceFixture['members']) =>
      connectMcp(t.app, await makeMcpToken(db, { member: who, scopes: ['read'], workspace: f }));
    const view = async (
      who: keyof WorkspaceFixture['members'],
      input: { name: string; teamId: string; shared: boolean; filters?: ViewFilter },
    ) => {
      const made = await createView(db.orm, await actorOf(db, f, who, 'mcp'), {
        ...input,
        filters: input.filters ?? {},
        display: DEFAULT_DISPLAY,
      });
      if (!made.ok) throw new Error(`view setup refused: ${made.code}`);
      return made.value;
    };
    return { db, f, open, view };
  }

  it('view_run returns the same ids as the web engine on the same view', async () => {
    const { db, f, open, view } = await setup();
    const client = await open('member');
    try {
      const label = await newLabel(db, f, 'hot');
      for (let i = 0; i < 12; i++) {
        const row = await makeIssue(db, f, f.teams.eng.id, `Run ${i}`, {
          priority: i % 5,
          assigneeId: i % 3 === 0 ? f.members.member.id : i % 3 === 1 ? f.members.admin.id : null,
          dueDate: i % 2 === 0 ? '2026-11-20' : '2027-01-01',
          ...(i % 4 === 0 ? { labelIds: [label.id] } : {}),
        });
        if (!row) throw new Error('setup');
      }
      const filters: ViewFilter = {
        priority: [1, 2, 3],
        assignee: ['me', 'none'],
        due: ['overdue', 'none'],
      };
      const saved = await view('member', {
        name: 'Mine to run',
        teamId: f.teams.eng.id,
        shared: true,
        filters,
      });

      // What the web engine decides, from the rows of the database.
      const states = await db.orm
        .select()
        .from(workflowState)
        .where(eq(workflowState.workspaceId, f.workspaceId));
      const typeOf = new Map(states.map((s) => [s.id, s.type]));
      const rows = await db.orm
        .select()
        .from(issue)
        .where(and(eq(issue.workspaceId, f.workspaceId), eq(issue.teamId, f.teams.eng.id)));
      const links = await db.orm
        .select()
        .from(issueLabel)
        .where(eq(issueLabel.workspaceId, f.workspaceId));
      const test = compileFilter(filters, {
        meId: f.members.member.id,
        today: '2026-11-26',
        stateTypeOf: (id) => typeOf.get(id),
      });
      const expected = rows
        .filter((row) => row.archivedAt === null)
        .filter((row) =>
          test({
            identifier: `ENG-${row.number}`,
            labelIds: links.filter((l) => l.issueId === row.id).map((l) => l.labelId),
            issue: {
              title: row.title,
              state_id: row.stateId,
              priority: row.priority,
              assignee_id: row.assigneeId,
              creator_id: row.creatorId,
              due_date: row.dueDate,
              cycle_id: row.cycleId,
              project_id: row.projectId,
              project_milestone_id: row.projectMilestoneId,
            },
          }),
        )
        .map((row) => row.id);
      expect(expected.length).toBeGreaterThan(3);

      const got: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const answer = await callTool(client, 'view_run', {
          view: saved.id,
          today: '2026-11-26',
          limit: 5,
          ...(cursor ? { cursor } : {}),
        });
        expect(answer.isError, JSON.stringify(answer.data)).toBe(false);
        const page = answer.data as Page;
        got.push(...page.items.map((item) => item.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect([...got].sort()).toEqual([...expected].sort());
    } finally {
      await client.close();
    }
  });

  it("another person's private view is not_found; a shared one is open to anyone who sees its team", async () => {
    const { f, open, view } = await setup();
    const personal = await view('member', {
      name: 'Only mine',
      teamId: f.teams.eng.id,
      shared: false,
    });
    const shared = await view('member', { name: 'For all', teamId: f.teams.eng.id, shared: true });
    const admin = await open('admin');
    const member = await open('member');
    try {
      expect((await callTool(admin, 'view_run', { view: personal.id })).data).toEqual({
        error: 'not_found',
        message: 'Not found.',
      });
      expect((await callTool(member, 'view_run', { view: personal.id })).isError).toBe(false);
      expect((await callTool(admin, 'view_run', { view: shared.id })).isError).toBe(false);
      for (const bad of ['nonsense', crypto.randomUUID()]) {
        expect((await callTool(admin, 'view_run', { view: bad })).data).toMatchObject({
          error: 'not_found',
        });
      }
    } finally {
      await admin.close();
      await member.close();
    }
  });

  it('a view of a team the person left is not_found, and a view filtered on a private label shows nothing of that team', async () => {
    const { db, f, open, view } = await setup();
    const secretLabel = await newLabel(db, f, 'secret-label', { teamId: f.teams.ops.id });
    const secret = await makeIssue(
      db,
      f,
      f.teams.ops.id,
      'Secret work',
      { labelIds: [secretLabel.id] },
      'member',
    );
    const inOps = await view('member', { name: 'Ops view', teamId: f.teams.ops.id, shared: true });
    const onLabel = await view('member', {
      name: 'On the label',
      teamId: f.teams.eng.id,
      shared: true,
      filters: { label: [secretLabel.id] },
    });
    const admin = await open('admin');
    const member = await open('member');
    try {
      expect(
        ((await callTool(member, 'view_run', { view: onLabel.id })).data as Page).items.map(
          (i) => i.id,
        ),
      ).toEqual([]);
      expect(
        ((await callTool(admin, 'view_run', { view: onLabel.id })).data as Page).items,
      ).toEqual([]);
      expect(
        ((await callTool(member, 'view_run', { view: inOps.id })).data as Page).items.map(
          (i) => i.id,
        ),
      ).toContain(secret.id);
      expect((await callTool(admin, 'view_run', { view: inOps.id })).data).toMatchObject({
        error: 'not_found',
      });
      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, f.teams.ops.id), eq(teamMember.memberId, f.members.member.id)),
        );
      expect((await callTool(member, 'view_run', { view: inOps.id })).data).toMatchObject({
        error: 'not_found',
      });
    } finally {
      await admin.close();
      await member.close();
    }
  });

  it('view_list shows the own and the shared views of visible teams only', async () => {
    const { f, open, view } = await setup();
    const mine = await view('member', { name: 'Mine', teamId: f.teams.eng.id, shared: false });
    const shared = await view('member', { name: 'Shared', teamId: f.teams.eng.id, shared: true });
    const hidden = await view('member', {
      name: 'Ops shared',
      teamId: f.teams.ops.id,
      shared: true,
    });
    const admin = await open('admin');
    const member = await open('member');
    try {
      const listed = async (c: typeof admin, args: Record<string, unknown> = {}) =>
        (
          (await callTool(c, 'view_list', args)).data as {
            items: { id: string; name: string; shared: boolean; team: { key: string } | null }[];
          }
        ).items;
      expect((await listed(admin)).map((v) => v.id)).toEqual([shared.id]);
      const own = await listed(member);
      expect(own.map((v) => v.id).sort()).toEqual([mine.id, shared.id, hidden.id].sort());
      expect(own.find((v) => v.id === mine.id)).toMatchObject({
        name: 'Mine',
        shared: false,
        team: { key: 'ENG' },
      });
      expect((await listed(member, { team: 'OPS' })).map((v) => v.id)).toEqual([hidden.id]);
      expect((await callTool(admin, 'view_list', { team: 'OPS' })).data).toMatchObject({
        error: 'not_found',
      });
    } finally {
      await admin.close();
      await member.close();
    }
  });

  it('label_list of a private team the person is not in shows none of its labels', async () => {
    const { db, f, open } = await setup();
    const everyone = await newLabel(db, f, 'for-everyone');
    const engOnly = await newLabel(db, f, 'eng-only', { teamId: f.teams.eng.id });
    const opsOnly = await newLabel(db, f, 'ops-only', { teamId: f.teams.ops.id });
    const admin = await open('admin');
    const member = await open('member');
    try {
      type Labels = {
        items: { id: string; name: string; color: string; team: { key: string } | null }[];
      };
      const seen = ((await callTool(admin, 'label_list', {})).data as Labels).items;
      expect(seen.map((l) => l.id)).toEqual(expect.arrayContaining([everyone.id, engOnly.id]));
      expect(seen.map((l) => l.id)).not.toContain(opsOnly.id);
      expect(seen.find((l) => l.id === engOnly.id)).toMatchObject({
        name: 'eng-only',
        team: { key: 'ENG' },
      });
      expect(seen.find((l) => l.id === everyone.id)?.team).toBeNull();
      // Asked for by team: the team itself is not there for the admin.
      expect((await callTool(admin, 'label_list', { team: 'OPS' })).data).toMatchObject({
        error: 'not_found',
      });
      const all = ((await callTool(member, 'label_list', {})).data as Labels).items;
      expect(all.map((l) => l.id)).toContain(opsOnly.id);
      const forOps = ((await callTool(member, 'label_list', { team: 'OPS' })).data as Labels).items;
      expect(forOps.map((l) => l.id)).toEqual(expect.arrayContaining([everyone.id, opsOnly.id]));
      expect(forOps.map((l) => l.id)).not.toContain(engOnly.id);
    } finally {
      await admin.close();
      await member.close();
    }
  });
});
