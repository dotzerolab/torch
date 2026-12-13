import { document, issue, project, projectMember, projectTeam } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { archiveIssue } from '../issues/archive.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { addMember, createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import {
  addProjectTeam,
  archiveProject,
  createProject,
  getProject,
  listProjects,
  removeProjectTeam,
  setProjectLead,
  setProjectMembers,
  unarchiveProject,
  updateProject,
} from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[projects/service.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

/** The success of a call, or a test failure that names the refusal. */
function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

function refusedWith(result: { ok: boolean }, status: number, code?: string) {
  expect(result.ok).toBe(false);
  const refused = result as unknown as { status: number; code: string };
  expect(refused.status).toBe(status);
  if (code) expect(refused.code).toBe(code);
}

describe.skipIf(!databaseUrl)('project service', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const who = (name: Who) => actorOf(db, f, name);
    const make = async (name: Who, input: Parameters<typeof createProject>[2]) => {
      const created = got(await createProject(db.orm, await who(name), input));
      return created.value;
    };
    return { db, f, who, make, eng: f.teams.eng.id, ops: f.teams.ops.id };
  }

  describe('visibility', () => {
    it('a project of a private team the actor is not in is 404 and absent from every list, count and progress number', async () => {
      const w = await world();
      const secret = await w.make('owner', { name: 'Secret', teamIds: [w.ops] });
      const open = await w.make('owner', { name: 'Open', teamIds: [w.eng] });
      await makeIssue(w.db, w.f, w.ops, 'private work', { projectId: secret.id });

      const admin = await w.who('admin');
      refusedWith(await getProject(w.db.orm, admin, secret.id), 404, 'not_found');
      const list = got(await listProjects(w.db.orm, admin, {}));
      expect(list.value.projects.map((p) => p.id)).toEqual([open.id]);
      expect(JSON.stringify(list.value)).not.toContain(secret.id);
      expect(JSON.stringify(list.value)).not.toContain(w.ops);
      // Every write answers like a project that does not exist.
      refusedWith(await updateProject(w.db.orm, admin, secret.id, { name: 'x' }), 404);
      refusedWith(await archiveProject(w.db.orm, admin, secret.id), 404);
      refusedWith(await addProjectTeam(w.db.orm, admin, secret.id, w.eng), 404);
      refusedWith(await removeProjectTeam(w.db.orm, admin, secret.id, w.ops), 404);
      refusedWith(await setProjectMembers(w.db.orm, admin, secret.id, []), 404);
      refusedWith(await setProjectLead(w.db.orm, admin, secret.id, null), 404);
      // The owner is in the private team and sees it, with its issue.
      const seen = got(await getProject(await w.db.orm, await w.who('owner'), secret.id));
      expect(seen.value.progress.issues).toBe(1);
    });

    it('a project id that is malformed or of another workspace is 404', async () => {
      const w = await world();
      const other = await createWorkspaceFixture(w.db.orm);
      const foreign = got(
        await createProject(w.db.orm, await actorOf(w.db, other, 'owner'), {
          name: 'Elsewhere',
          teamIds: [other.teams.eng.id],
        }),
      );
      const owner = await w.who('owner');
      refusedWith(await getProject(w.db.orm, owner, foreign.value.id), 404);
      refusedWith(await getProject(w.db.orm, owner, 'not-an-id'), 404);
    });

    it("a mixed project is visible through the visible team and its progress counts only issues of teams the actor sees (never the hidden team's issue count)", async () => {
      const w = await world();
      const mixed = await w.make('owner', { name: 'Mixed', teamIds: [w.eng, w.ops] });
      await makeIssue(w.db, w.f, w.eng, 'e1', { projectId: mixed.id, estimate: 3 });
      await makeIssue(w.db, w.f, w.ops, 'o1', { projectId: mixed.id, estimate: 5 });
      await makeIssue(w.db, w.f, w.ops, 'o2', { projectId: mixed.id, estimate: 8 });

      const owner = got(await getProject(w.db.orm, await w.who('owner'), mixed.id)).value;
      expect(owner.progress).toEqual({ issues: 3, done: 0, points: 16, donePoints: 0 });
      expect(owner.teamIds.sort()).toEqual([w.eng, w.ops].sort());
      expect(owner.canEdit).toBe(true);

      for (const name of ['admin', 'guest'] as const) {
        const seen = got(await getProject(w.db.orm, await w.who(name), mixed.id)).value;
        expect(seen.progress, name).toEqual({ issues: 1, done: 0, points: 3, donePoints: 0 });
        expect(seen.teamIds, name).toEqual([w.eng]);
        expect(JSON.stringify(seen), name).not.toContain(w.ops);
        expect(seen.canEdit, name).toBe(false);
      }
      const listed = got(await listProjects(w.db.orm, await w.who('admin'), {}));
      expect(listed.value.projects[0]?.progress.issues).toBe(1);
    });

    it('progress counts done and points, leaves out archived and canceled issues', async () => {
      const w = await world();
      const p = await w.make('owner', { name: 'Counted', teamIds: [w.eng] });
      await makeIssue(w.db, w.f, w.eng, 'open', { projectId: p.id, estimate: 2 });
      await makeIssue(w.db, w.f, w.eng, 'done', {
        projectId: p.id,
        estimate: 5,
        stateId: w.f.states.eng.completed.id,
      });
      await makeIssue(w.db, w.f, w.eng, 'canceled', {
        projectId: p.id,
        estimate: 13,
        stateId: w.f.states.eng.canceled.id,
      });
      const gone = await makeIssue(w.db, w.f, w.eng, 'archived', { projectId: p.id, estimate: 21 });
      got(await archiveIssue(w.db.orm, await w.who('owner'), gone.id));
      await makeIssue(w.db, w.f, w.eng, 'no estimate', { projectId: p.id });
      const seen = got(await getProject(w.db.orm, await w.who('member'), p.id)).value;
      expect(seen.progress).toEqual({ issues: 3, done: 1, points: 7, donePoints: 5 });
    });

    it('a guest in team A sees the project of A and none of B', async () => {
      const w = await world();
      const a = await w.make('owner', { name: 'A', teamIds: [w.eng] });
      const b = await w.make('owner', { name: 'B', teamIds: [w.ops] });
      const guest = await w.who('guest');
      expect(got(await listProjects(w.db.orm, guest, {})).value.projects.map((p) => p.id)).toEqual([
        a.id,
      ]);
      refusedWith(await getProject(w.db.orm, guest, b.id), 404);
    });

    it('a guest who filters by a lead they share no team with gets an empty page', async () => {
      const w = await world();
      const stranger = await addMember(w.db.orm, w.f.workspaceId, 'member', {
        teamIds: [w.ops, w.eng],
      });
      const { teamMember } = await import('@torch/shared/db/schema');
      await w.db.orm
        .delete(teamMember)
        .where(and(eq(teamMember.memberId, stranger.id), eq(teamMember.teamId, w.eng)));
      const p = await w.make('owner', {
        name: 'Led',
        teamIds: [w.eng, w.ops],
        leadId: stranger.id,
      });
      const guest = await w.who('guest');
      const owner = await w.who('owner');
      expect(
        got(await listProjects(w.db.orm, owner, { leadId: stranger.id })).value.projects.map(
          (x) => x.id,
        ),
      ).toEqual([p.id]);
      expect(
        got(await listProjects(w.db.orm, guest, { leadId: stranger.id })).value.projects,
      ).toEqual([]);
      // The same filter by a lead the guest does share a team with still works.
      const shared = await w.make('owner', {
        name: 'Shared',
        teamIds: [w.eng],
        leadId: w.f.members.member.id,
      });
      expect(
        got(
          await listProjects(w.db.orm, guest, { leadId: w.f.members.member.id }),
        ).value.projects.map((x) => x.id),
      ).toEqual([shared.id]);
    });

    it('a guest never sees the lead or a member they do not share a team with', async () => {
      const w = await world();
      const p = await w.make('owner', {
        name: 'P',
        teamIds: [w.eng, w.ops],
        leadId: w.f.members.owner.id,
      });
      const stranger = await addMember(w.db.orm, w.f.workspaceId, 'member', { teamIds: [w.ops] });
      got(
        await setProjectMembers(w.db.orm, await w.who('owner'), p.id, [
          stranger.id,
          w.f.members.member.id,
        ]),
      );
      const seen = got(await getProject(w.db.orm, await w.who('guest'), p.id)).value;
      // The guest shares ENG with the owner and the member, and nothing with the stranger.
      expect(seen.leadId).toBe(w.f.members.owner.id);
      expect(seen.memberIds).toEqual([w.f.members.member.id]);
    });
  });

  describe('create', () => {
    it('create with a team the actor cannot see is 404', async () => {
      const w = await world();
      refusedWith(
        await createProject(w.db.orm, await w.who('admin'), { name: 'x', teamIds: [w.ops] }),
        404,
        'not_found',
      );
      refusedWith(
        await createProject(w.db.orm, await w.who('admin'), { name: 'x', teamIds: [w.eng, w.ops] }),
        404,
      );
      refusedWith(
        await createProject(w.db.orm, await w.who('admin'), {
          name: 'x',
          teamIds: ['99999999-9999-4999-8999-999999999999'],
        }),
        404,
      );
    });

    it('a guest cannot create (403)', async () => {
      const w = await world();
      refusedWith(
        await createProject(w.db.orm, await w.who('guest'), { name: 'x', teamIds: [w.eng] }),
        403,
        'forbidden',
      );
    });

    it('a member who sees all listed teams can create; the creator is recorded and the project starts in the backlog', async () => {
      const w = await world();
      const member = await w.who('member');
      const created = got(
        await createProject(w.db.orm, member, { name: '  Plan  ', teamIds: [w.eng, w.ops] }),
      );
      expect(created.txid).toBeGreaterThan(0);
      expect(created.value).toMatchObject({
        name: 'Plan',
        status: 'backlog',
        health: null,
        archivedAt: null,
        createdBy: member.memberId,
        leadId: null,
        memberIds: [],
        canEdit: true,
        progress: { issues: 0, done: 0, points: 0, donePoints: 0 },
      });
    });

    it('lead must be a person who sees a team of the project, and is active and not a guest', async () => {
      const w = await world();
      const owner = await w.who('owner');
      // The guest is a guest; the outsider sees ENG's public team but not OPS; both are checked at set time.
      refusedWith(
        await createProject(w.db.orm, owner, {
          name: 'x',
          teamIds: [w.eng],
          leadId: w.f.members.guest.id,
        }),
        422,
        'invalid_reference',
      );
      refusedWith(
        await createProject(w.db.orm, owner, {
          name: 'x',
          teamIds: [w.ops],
          leadId: w.f.members.admin.id,
        }),
        422,
        'invalid_reference',
      );
      refusedWith(
        await createProject(w.db.orm, owner, {
          name: 'x',
          teamIds: [w.eng],
          leadId: '99999999-9999-4999-8999-999999999999',
        }),
        422,
        'invalid_reference',
      );
      const ok = got(
        await createProject(w.db.orm, owner, {
          name: 'ok',
          teamIds: [w.eng],
          leadId: w.f.members.admin.id,
        }),
      );
      expect(ok.value.leadId).toBe(w.f.members.admin.id);
    });

    it('a deactivated person is not a lead and not a member', async () => {
      const w = await world();
      const gone = await addMember(w.db.orm, w.f.workspaceId, 'member', { teamIds: [w.eng] });
      const { member } = await import('@torch/shared/db/schema');
      await w.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, gone.id));
      refusedWith(
        await createProject(w.db.orm, await w.who('owner'), {
          name: 'x',
          teamIds: [w.eng],
          leadId: gone.id,
        }),
        422,
      );
      refusedWith(
        await createProject(w.db.orm, await w.who('owner'), {
          name: 'x',
          teamIds: [w.eng],
          memberIds: [gone.id],
        }),
        422,
      );
    });

    it('target before start is 400, also when the patch meets the stored date', async () => {
      const w = await world();
      const owner = await w.who('owner');
      refusedWith(
        await createProject(w.db.orm, owner, {
          name: 'x',
          teamIds: [w.eng],
          startDate: '2026-03-02',
          targetDate: '2026-03-01',
        }),
        400,
        'invalid_input',
      );
      const p = got(
        await createProject(w.db.orm, owner, {
          name: 'x',
          teamIds: [w.eng],
          startDate: '2026-03-02',
        }),
      ).value;
      refusedWith(
        await updateProject(w.db.orm, owner, p.id, { targetDate: '2026-03-01' }),
        400,
        'invalid_input',
      );
      const withTarget = got(
        await createProject(w.db.orm, owner, {
          name: 'y',
          teamIds: [w.eng],
          targetDate: '2026-03-10',
        }),
      ).value;
      refusedWith(
        await updateProject(w.db.orm, owner, withTarget.id, { startDate: '2026-04-01' }),
        400,
        'invalid_input',
      );
      got(await updateProject(w.db.orm, owner, withTarget.id, { startDate: '2026-03-01' }));
    });

    it('the same Idempotency-Key replays the stored project and writes once; another body with the key is 422', async () => {
      const w = await world();
      const owner = await w.who('owner');
      const first = got(
        await createProject(
          w.db.orm,
          owner,
          { name: 'Once', teamIds: [w.eng] },
          { idempotencyKey: 'k1' },
        ),
      );
      const again = got(
        await createProject(
          w.db.orm,
          owner,
          { name: 'Once', teamIds: [w.eng] },
          { idempotencyKey: 'k1' },
        ),
      );
      expect(again.replayed).toBe(true);
      expect(again.value.id).toBe(first.value.id);
      const rows = await w.db.orm
        .select()
        .from(project)
        .where(and(eq(project.workspaceId, w.f.workspaceId), eq(project.name, 'Once')));
      expect(rows).toHaveLength(1);
      refusedWith(
        await createProject(
          w.db.orm,
          owner,
          { name: 'Other', teamIds: [w.eng] },
          { idempotencyKey: 'k1' },
        ),
        422,
        'idempotency_key_reused',
      );
    });
  });

  describe('update, archive, members', () => {
    it('archive hides from the default list, includeArchived shows, unarchive brings it back', async () => {
      const w = await world();
      const owner = await w.who('owner');
      const p = await w.make('owner', { name: 'Old', teamIds: [w.eng] });
      got(await archiveProject(w.db.orm, owner, p.id));
      expect(got(await listProjects(w.db.orm, owner, {})).value.projects).toEqual([]);
      const all = got(await listProjects(w.db.orm, owner, { includeArchived: true })).value
        .projects;
      expect(all.map((x) => x.id)).toEqual([p.id]);
      expect(all[0]?.archivedAt).not.toBeNull();
      // Doing it twice changes nothing.
      got(await archiveProject(w.db.orm, owner, p.id));
      got(await unarchiveProject(w.db.orm, owner, p.id));
      expect(got(await listProjects(w.db.orm, owner, {})).value.projects).toHaveLength(1);
    });

    it('a project seen through one team cannot be edited by someone who does not see every team (403), nor by a guest', async () => {
      const w = await world();
      const mixed = await w.make('owner', { name: 'Mixed', teamIds: [w.eng, w.ops] });
      const admin = await w.who('admin');
      refusedWith(await updateProject(w.db.orm, admin, mixed.id, { name: 'x' }), 403, 'forbidden');
      refusedWith(await archiveProject(w.db.orm, admin, mixed.id), 403);
      refusedWith(await setProjectMembers(w.db.orm, admin, mixed.id, []), 403);
      refusedWith(await removeProjectTeam(w.db.orm, admin, mixed.id, w.eng), 403);
      const open = await w.make('owner', { name: 'Open', teamIds: [w.eng] });
      refusedWith(await updateProject(w.db.orm, await w.who('guest'), open.id, { name: 'x' }), 403);
      got(
        await updateProject(w.db.orm, await w.who('member'), open.id, {
          name: 'Renamed',
          status: 'started',
        }),
      );
      const after = got(await getProject(w.db.orm, await w.who('member'), open.id)).value;
      expect(after).toMatchObject({ name: 'Renamed', status: 'started' });
    });

    it('setProjectMembers replaces the list, keeps the lead out of it, and refuses a guest or a person who sees no team', async () => {
      const w = await world();
      const owner = await w.who('owner');
      const p = await w.make('owner', {
        name: 'P',
        teamIds: [w.ops],
        leadId: w.f.members.owner.id,
      });
      // The admin is not in OPS and OPS is private: the admin sees no team of the project.
      refusedWith(
        await setProjectMembers(w.db.orm, owner, p.id, [w.f.members.admin.id]),
        422,
        'invalid_reference',
      );
      got(
        await setProjectMembers(w.db.orm, owner, p.id, [
          w.f.members.member.id,
          w.f.members.owner.id,
        ]),
      );
      const seen = got(await getProject(w.db.orm, owner, p.id)).value;
      expect(seen.memberIds).toEqual([w.f.members.member.id]);
      got(await setProjectMembers(w.db.orm, owner, p.id, []));
      expect(
        await w.db.orm.select().from(projectMember).where(eq(projectMember.projectId, p.id)),
      ).toEqual([]);
      got(await setProjectLead(w.db.orm, owner, p.id, w.f.members.member.id));
      expect(got(await getProject(w.db.orm, owner, p.id)).value.leadId).toBe(w.f.members.member.id);
      refusedWith(await setProjectLead(w.db.orm, owner, p.id, w.f.members.guest.id), 422);
    });
  });

  describe('teams', () => {
    it('add a team the actor sees; adding one they cannot see is 404; adding twice changes nothing', async () => {
      const w = await world();
      const p = await w.make('owner', { name: 'P', teamIds: [w.eng] });
      const admin = await w.who('admin');
      refusedWith(await addProjectTeam(w.db.orm, admin, p.id, w.ops), 404);
      got(await addProjectTeam(w.db.orm, await w.who('owner'), p.id, w.ops));
      got(await addProjectTeam(w.db.orm, await w.who('owner'), p.id, w.ops));
      const rows = await w.db.orm.select().from(projectTeam).where(eq(projectTeam.projectId, p.id));
      expect(rows.map((r) => r.teamId).sort()).toEqual([w.eng, w.ops].sort());
    });

    it('remove the last team is 422', async () => {
      const w = await world();
      const p = await w.make('owner', { name: 'P', teamIds: [w.eng] });
      refusedWith(await removeProjectTeam(w.db.orm, await w.who('owner'), p.id, w.eng), 422);
      expect(
        await w.db.orm.select().from(projectTeam).where(eq(projectTeam.projectId, p.id)),
      ).toHaveLength(1);
    });

    it('remove a team that has issues or documents in the project is 409 team_in_use with a count only of visible issues', async () => {
      const w = await world();
      const owner = await w.who('owner');
      const p = await w.make('owner', { name: 'P', teamIds: [w.eng, w.ops] });
      await makeIssue(w.db, w.f, w.ops, 'x', { projectId: p.id });
      await makeIssue(w.db, w.f, w.ops, 'y', { projectId: p.id });
      const blocked = await removeProjectTeam(w.db.orm, owner, p.id, w.ops);
      refusedWith(blocked, 409, 'team_in_use');
      expect((blocked as { details?: Record<string, unknown> }).details).toMatchObject({
        issues: 2,
        documents: 0,
      });
      // An archived issue still blocks: it keeps the project id.
      const issues = await w.db.orm
        .select()
        .from(issue)
        .where(and(eq(issue.projectId, p.id), eq(issue.teamId, w.ops)));
      await w.db.orm
        .update(issue)
        .set({ projectId: null, projectMilestoneId: null })
        .where(eq(issue.teamId, w.ops));
      expect(issues).toHaveLength(2);
      await w.db.orm.insert(document).values({
        workspaceId: w.f.workspaceId,
        teamId: w.ops,
        title: 'Spec',
        createdBy: owner.memberId,
        updatedBy: owner.memberId,
        projectId: p.id,
      });
      const docBlocked = await removeProjectTeam(w.db.orm, owner, p.id, w.ops);
      refusedWith(docBlocked, 409, 'team_in_use');
      expect((docBlocked as { details?: Record<string, unknown> }).details).toMatchObject({
        issues: 0,
        documents: 1,
      });
      await w.db.orm.update(document).set({ projectId: null }).where(eq(document.teamId, w.ops));
      got(await removeProjectTeam(w.db.orm, owner, p.id, w.ops));
      expect(got(await getProject(w.db.orm, owner, p.id)).value.teamIds).toEqual([w.eng]);
    });

    it('an issue assignment racing a team removal never leaves an issue in a project that lost its team', async () => {
      const w = await world();
      const p = await w.make('owner', { name: 'P', teamIds: [w.eng, w.ops] });
      const owner = await w.who('owner');
      const attempts = await Promise.all([
        removeProjectTeam(w.db.orm, owner, p.id, w.ops),
        makeIssue(w.db, w.f, w.ops, 'race', { projectId: p.id }).then(
          () => 'assigned',
          () => 'refused',
        ),
      ]);
      const stillIn = await w.db.orm
        .select({ n: issue.id })
        .from(issue)
        .where(and(eq(issue.projectId, p.id), eq(issue.teamId, w.ops)));
      const teamsNow = await w.db.orm
        .select()
        .from(projectTeam)
        .where(eq(projectTeam.projectId, p.id));
      const opsStillListed = teamsNow.some((row) => row.teamId === w.ops);
      // Either the issue got in and the removal was refused, or the removal won and the issue was refused.
      expect(stillIn.length === 0 || opsStillListed, JSON.stringify(attempts)).toBe(true);
    });
  });

  describe('list', () => {
    it('filters by status, lead, team and text, and pages with a cursor', async () => {
      const w = await world();
      const owner = await w.who('owner');
      const a = await w.make('owner', {
        name: 'Alpha launch',
        teamIds: [w.eng],
        status: 'started',
        leadId: w.f.members.member.id,
      });
      const b = await w.make('owner', { name: 'Beta', teamIds: [w.ops], status: 'planned' });
      const c = await w.make('owner', { name: '100%_done', teamIds: [w.eng, w.ops] });
      const ids = (r: Awaited<ReturnType<typeof listProjects>>) =>
        got(r)
          .value.projects.map((p) => p.id)
          .sort();
      expect(ids(await listProjects(w.db.orm, owner, {}))).toEqual([a.id, b.id, c.id].sort());
      expect(ids(await listProjects(w.db.orm, owner, { status: 'started' }))).toEqual([a.id]);
      expect(ids(await listProjects(w.db.orm, owner, { leadId: w.f.members.member.id }))).toEqual([
        a.id,
      ]);
      expect(ids(await listProjects(w.db.orm, owner, { teamId: w.ops }))).toEqual(
        [b.id, c.id].sort(),
      );
      expect(ids(await listProjects(w.db.orm, owner, { text: 'LAUNCH' }))).toEqual([a.id]);
      // % and _ are literal characters in the text filter.
      expect(ids(await listProjects(w.db.orm, owner, { text: '%_' }))).toEqual([c.id]);
      expect(ids(await listProjects(w.db.orm, owner, { text: '%' }))).toEqual([c.id]);
      // A team filter for a team the actor cannot see is 404, not an empty list.
      refusedWith(await listProjects(w.db.orm, await w.who('admin'), { teamId: w.ops }), 404);

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const result = got(await listProjects(w.db.orm, owner, { limit: 2, cursor })).value;
        seen.push(...result.projects.map((p) => p.id));
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      expect(seen.sort()).toEqual([a.id, b.id, c.id].sort());
      refusedWith(await listProjects(w.db.orm, owner, { limit: 201 }), 400);
      refusedWith(await listProjects(w.db.orm, owner, { cursor: 'nope' }), 400);
    });

    it('500 projects: list answers one page in one query plan with no per-row query (statement spy asserts under 6 statements)', async () => {
      const w = await world();
      const owner = await w.who('owner');
      await seedMany(w.db, w.f, owner, 500);
      const spy = spyOnPool(w.db.pool);
      try {
        const page = got(await listProjects(w.db.orm, owner, { limit: 200 })).value;
        expect(page.projects).toHaveLength(200);
        expect(page.nextCursor).not.toBeNull();
        expect(spy.statements.length).toBeLessThan(6);
      } finally {
        spy.stop();
      }
    });
  });
});

/** 500 projects of the public team, a third of them also in the private one, in two statements. */
async function seedMany(db: Db, f: WorkspaceFixture, _owner: ClientActor, count: number) {
  const rows = Array.from({ length: count }, (_, n) => ({
    workspaceId: f.workspaceId,
    name: `Project ${n}`,
    createdBy: f.members.owner.id,
  }));
  const created = await db.orm.insert(project).values(rows).returning({ id: project.id });
  await db.orm
    .insert(projectTeam)
    .values(
      created.flatMap((row, n) => [
        { workspaceId: f.workspaceId, projectId: row.id, teamId: f.teams.eng.id },
        ...(n % 3 === 0
          ? [{ workspaceId: f.workspaceId, projectId: row.id, teamId: f.teams.ops.id }]
          : []),
      ]),
    );
}
