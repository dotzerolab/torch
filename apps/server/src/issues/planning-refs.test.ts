// The cycle, the project and the milestone of an issue: what the server accepts, refuses and writes, for a create and
// for an update. Plain inserts make the planning rows (the planning services are built in later slices).
import {
  cycle,
  issue,
  project,
  projectMilestone,
  projectTeam,
  workflowState,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { createWorkspaceFixture, pgErrorCode, type WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness } from '../test/v1-harness.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { issueSchema } from '../v1/schemas.ts';
import { createIssue } from './create-issue.ts';
import { getIssue } from './get-issue.ts';
import { listIssues } from './list.ts';
import { updateIssue } from './update-issue.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[issues/planning-refs.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const CYCLE_MS = 14 * 24 * 60 * 60 * 1000;

describe.skipIf(!databaseUrl)('the cycle, project and milestone of an issue', () => {
  const getDb = useSharedDatabase();
  let counter = 0;

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f };
  }

  async function makeCycle(
    db: Db,
    f: WorkspaceFixture,
    teamId: string,
    opts: { completed?: boolean } = {},
  ) {
    const n = ++counter;
    const startsAt = new Date(Date.UTC(2027, 0, 4) + n * CYCLE_MS);
    const [row] = await db.orm
      .insert(cycle)
      .values({
        workspaceId: f.workspaceId,
        teamId,
        number: n,
        startsAt,
        endsAt: new Date(startsAt.getTime() + CYCLE_MS),
        timezone: 'UTC',
        startedAt: startsAt,
        completedAt: opts.completed ? new Date(startsAt.getTime() + CYCLE_MS) : null,
      })
      .returning();
    if (!row) throw new Error('cycle insert returned no row');
    return row;
  }

  async function makeProject(
    db: Db,
    f: WorkspaceFixture,
    teamIds: string[],
    opts: { archived?: boolean } = {},
  ) {
    const [row] = await db.orm
      .insert(project)
      .values({
        workspaceId: f.workspaceId,
        name: `Project ${++counter}`,
        createdBy: f.members.owner.id,
        archivedAt: opts.archived ? new Date() : null,
      })
      .returning();
    if (!row) throw new Error('project insert returned no row');
    await db.orm
      .insert(projectTeam)
      .values(teamIds.map((teamId) => ({ workspaceId: f.workspaceId, projectId: row.id, teamId })));
    return row;
  }

  async function makeMilestone(db: Db, f: WorkspaceFixture, projectId: string) {
    const [row] = await db.orm
      .insert(projectMilestone)
      .values({ workspaceId: f.workspaceId, projectId, name: `Milestone ${++counter}` })
      .returning();
    if (!row) throw new Error('milestone insert returned no row');
    return row;
  }

  async function row(db: Db, issueId: string) {
    const [found] = await db.orm.select().from(issue).where(eq(issue.id, issueId));
    if (!found) throw new Error('issue vanished');
    return found;
  }

  const update = async (
    db: Db,
    f: WorkspaceFixture,
    who: Who,
    issueId: string,
    changes: Parameters<typeof updateIssue>[3],
    opts?: Parameters<typeof updateIssue>[4],
  ) => updateIssue(db.orm, await actorOf(db, f, who), issueId, changes, opts);

  const create = async (db: Db, f: WorkspaceFixture, who: Who, input: Record<string, unknown>) =>
    createIssue(db.orm, await actorOf(db, f, who), {
      teamId: f.teams.eng.id,
      title: 'Planned',
      ...input,
    } as Parameters<typeof createIssue>[2]);

  /** The refusal of an update: status, code and details. A success fails the test. */
  const refusalOf = (result: Awaited<ReturnType<typeof updateIssue>>) => {
    if (result.ok) throw new Error('expected a refusal, the call succeeded');
    return {
      status: result.status,
      code: result.code,
      message: result.message,
      details: result.details,
    };
  };

  describe('the cycle', () => {
    it('an open cycle of the issue’s team is accepted, and leaving it is always allowed', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'In a cycle');
      const open = await makeCycle(db, f, f.teams.eng.id);

      const joined = await update(db, f, 'member', target.id, { cycleId: open.id });
      expect(joined.ok).toBe(true);
      expect((await row(db, target.id)).cycleId).toBe(open.id);

      const left = await update(db, f, 'member', target.id, { cycleId: null });
      expect(left.ok).toBe(true);
      expect((await row(db, target.id)).cycleId).toBeNull();
    });

    it('a cycle of another team is invalid_reference, for a create and for an update', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Eng issue');
      const opsCycle = await makeCycle(db, f, f.teams.ops.id);

      expect(
        refusalOf(await update(db, f, 'owner', target.id, { cycleId: opsCycle.id })),
      ).toMatchObject({
        status: 422,
        code: 'invalid_reference',
        details: { field: 'cycleId' },
      });
      const made = await create(db, f, 'owner', { cycleId: opsCycle.id });
      expect(made.ok ? 'created' : `${made.error.status} ${made.error.code}`).toBe(
        '422 invalid_reference',
      );
      // An id that exists nowhere answers exactly the same.
      const missing = refusalOf(await update(db, f, 'owner', target.id, { cycleId: UNKNOWN }));
      expect(missing).toEqual(
        refusalOf(await update(db, f, 'owner', target.id, { cycleId: opsCycle.id })),
      );
      expect((await row(db, target.id)).cycleId).toBeNull();
    });

    it('a completed cycle is 409 cycle_closed, and editing the title of an issue already in a completed cycle is still 200', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Stuck in the past');
      const open = await makeCycle(db, f, f.teams.eng.id);
      const closed = await makeCycle(db, f, f.teams.eng.id, { completed: true });

      // Moving INTO a closed cycle is refused, for an update and for a create.
      expect(
        refusalOf(await update(db, f, 'member', target.id, { cycleId: closed.id })),
      ).toMatchObject({
        status: 409,
        code: 'cycle_closed',
      });
      const made = await create(db, f, 'member', { cycleId: closed.id });
      expect(made.ok ? 'created' : `${made.error.status} ${made.error.code}`).toBe(
        '409 cycle_closed',
      );

      // An issue that sits in a closed cycle (it finished there) keeps editing: only a change to a closed cycle is refused.
      await update(db, f, 'member', target.id, { cycleId: open.id });
      await db.orm.update(cycle).set({ completedAt: new Date() }).where(eq(cycle.id, open.id));
      const edited = await update(db, f, 'member', target.id, { title: 'Renamed' });
      expect(edited.ok).toBe(true);
      expect(await row(db, target.id)).toMatchObject({ title: 'Renamed', cycleId: open.id });
      // Naming the cycle it already has is not a change either.
      expect((await update(db, f, 'member', target.id, { cycleId: open.id })).ok).toBe(true);
      // Leaving a closed cycle is allowed.
      expect((await update(db, f, 'member', target.id, { cycleId: null })).ok).toBe(true);
    });

    it('a create may start in an open cycle, a project and a milestone', async () => {
      const { db, f } = await world();
      const open = await makeCycle(db, f, f.teams.eng.id);
      const proj = await makeProject(db, f, [f.teams.eng.id]);
      const milestone = await makeMilestone(db, f, proj.id);

      const made = await create(db, f, 'member', {
        cycleId: open.id,
        projectId: proj.id,
        projectMilestoneId: milestone.id,
      });
      if (!made.ok) throw new Error(`refused: ${made.error.code}`);
      expect(made.body.issue).toMatchObject({
        cycleId: open.id,
        projectId: proj.id,
        projectMilestoneId: milestone.id,
      });
      expect(await row(db, made.body.issue.id)).toMatchObject({
        cycleId: open.id,
        projectId: proj.id,
        projectMilestoneId: milestone.id,
      });
    });

    it('a milestone without a project in one create is invalid_input', async () => {
      const { db, f } = await world();
      const proj = await makeProject(db, f, [f.teams.eng.id]);
      const milestone = await makeMilestone(db, f, proj.id);

      const made = await create(db, f, 'member', { projectMilestoneId: milestone.id });
      expect(made.ok ? 'created' : made.error.code).toBe('invalid_input');
    });

    it('a refused create keeps no number and writes nothing', async () => {
      const { db, f } = await world();
      const opsCycle = await makeCycle(db, f, f.teams.ops.id);
      const before = await db.orm.select().from(issue).where(eq(issue.teamId, f.teams.eng.id));

      await create(db, f, 'member', { cycleId: opsCycle.id });

      const after = await db.orm.select().from(issue).where(eq(issue.teamId, f.teams.eng.id));
      expect(after).toHaveLength(before.length);
    });
  });

  describe('the project', () => {
    it('a project that does not list the issue’s team is 422 project_not_available', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Eng issue');
      const opsOnly = await makeProject(db, f, [f.teams.ops.id]);

      expect(
        refusalOf(await update(db, f, 'owner', target.id, { projectId: opsOnly.id })),
      ).toMatchObject({
        status: 422,
        code: 'project_not_available',
      });
      const made = await create(db, f, 'owner', { projectId: opsOnly.id });
      expect(made.ok ? 'created' : `${made.error.status} ${made.error.code}`).toBe(
        '422 project_not_available',
      );
    });

    it('an archived project cannot receive issues', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Eng issue');
      const archived = await makeProject(db, f, [f.teams.eng.id], { archived: true });

      expect(
        refusalOf(await update(db, f, 'member', target.id, { projectId: archived.id })),
      ).toMatchObject({
        status: 422,
        code: 'project_not_available',
      });
    });

    it('a guest who created the issue may set a project they see, and may not set one they cannot see (no oracle)', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Guest issue', {}, 'guest');
      const visible = await makeProject(db, f, [f.teams.eng.id]);
      const mixed = await makeProject(db, f, [f.teams.eng.id, f.teams.ops.id]);
      const hidden = await makeProject(db, f, [f.teams.ops.id]);

      expect((await update(db, f, 'guest', target.id, { projectId: visible.id })).ok).toBe(true);
      // A project that spans a private team is seen through the public one.
      expect((await update(db, f, 'guest', target.id, { projectId: mixed.id })).ok).toBe(true);
      expect((await row(db, target.id)).projectId).toBe(mixed.id);

      const refusedHidden = refusalOf(
        await update(db, f, 'guest', target.id, { projectId: hidden.id }),
      );
      const refusedMissing = refusalOf(
        await update(db, f, 'guest', target.id, { projectId: UNKNOWN }),
      );
      expect(refusedHidden).toMatchObject({ status: 422, code: 'invalid_reference' });
      // A project the guest cannot see and one that does not exist give the same answer, byte for byte.
      expect(refusedHidden).toEqual(refusedMissing);
      const made = await create(db, f, 'guest', { projectId: hidden.id });
      expect(made.ok ? 'created' : made.error).toMatchObject({
        status: 422,
        code: 'invalid_reference',
        details: { field: 'projectId' },
      });
      expect((await row(db, target.id)).projectId).toBe(mixed.id);
    });

    it('a project stays on an issue through unrelated edits, whatever happens to its visibility', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Keeps its project');
      const proj = await makeProject(db, f, [f.teams.eng.id]);
      await update(db, f, 'member', target.id, { projectId: proj.id });
      await db.orm.update(project).set({ archivedAt: new Date() }).where(eq(project.id, proj.id));

      expect((await update(db, f, 'member', target.id, { title: 'Still here' })).ok).toBe(true);
      expect((await row(db, target.id)).projectId).toBe(proj.id);
    });
  });

  describe('the milestone', () => {
    it('changing the project clears the milestone, unless the request sets a milestone of the new project', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Moves between projects');
      const first = await makeProject(db, f, [f.teams.eng.id]);
      const second = await makeProject(db, f, [f.teams.eng.id]);
      const firstMilestone = await makeMilestone(db, f, first.id);
      const secondMilestone = await makeMilestone(db, f, second.id);

      await update(db, f, 'member', target.id, {
        projectId: first.id,
        projectMilestoneId: firstMilestone.id,
      });
      expect(await row(db, target.id)).toMatchObject({
        projectId: first.id,
        projectMilestoneId: firstMilestone.id,
      });

      // Naming the same project again changes nothing.
      await update(db, f, 'member', target.id, { projectId: first.id });
      expect((await row(db, target.id)).projectMilestoneId).toBe(firstMilestone.id);

      // A new project with no milestone in the request: the old milestone goes.
      await update(db, f, 'member', target.id, { projectId: second.id });
      expect(await row(db, target.id)).toMatchObject({
        projectId: second.id,
        projectMilestoneId: null,
      });

      // A new project with a milestone of that project: both are set.
      await update(db, f, 'member', target.id, { projectMilestoneId: secondMilestone.id });
      await update(db, f, 'member', target.id, {
        projectId: first.id,
        projectMilestoneId: firstMilestone.id,
      });
      expect(await row(db, target.id)).toMatchObject({
        projectId: first.id,
        projectMilestoneId: firstMilestone.id,
      });

      // Leaving the project leaves its milestone too.
      await update(db, f, 'member', target.id, { projectId: null });
      expect(await row(db, target.id)).toMatchObject({ projectId: null, projectMilestoneId: null });
    });

    it('a milestone of another project is 422 milestone_mismatch', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Mismatch');
      const mine = await makeProject(db, f, [f.teams.eng.id]);
      const other = await makeProject(db, f, [f.teams.eng.id]);
      const foreign = await makeMilestone(db, f, other.id);
      await update(db, f, 'member', target.id, { projectId: mine.id });

      // On its own, against the project the issue has.
      expect(
        refusalOf(await update(db, f, 'member', target.id, { projectMilestoneId: foreign.id })),
      ).toMatchObject({
        status: 422,
        code: 'milestone_mismatch',
      });
      // Together with a project it does not belong to.
      expect(
        refusalOf(
          await update(db, f, 'member', target.id, {
            projectId: mine.id,
            projectMilestoneId: foreign.id,
          }),
        ),
      ).toMatchObject({ status: 422, code: 'milestone_mismatch' });
      // An id that is no milestone answers the same.
      expect(
        refusalOf(await update(db, f, 'member', target.id, { projectMilestoneId: UNKNOWN })),
      ).toMatchObject({ status: 422, code: 'milestone_mismatch' });
      // A milestone with no project at all.
      const bare = await makeIssue(db, f, f.teams.eng.id, 'No project');
      expect(
        refusalOf(await update(db, f, 'member', bare.id, { projectMilestoneId: foreign.id })),
      ).toMatchObject({
        status: 422,
        code: 'milestone_mismatch',
      });
      expect((await row(db, target.id)).projectMilestoneId).toBeNull();
    });

    it('the milestone of a project the actor cannot see is not an oracle: a hidden project never reaches the milestone check', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Guest issue', {}, 'guest');
      const hidden = await makeProject(db, f, [f.teams.ops.id]);
      const milestone = await makeMilestone(db, f, hidden.id);

      expect(
        refusalOf(
          await update(db, f, 'guest', target.id, {
            projectId: hidden.id,
            projectMilestoneId: milestone.id,
          }),
        ),
      ).toMatchObject({ status: 422, code: 'invalid_reference' });
    });
  });

  describe('the answer and the list', () => {
    it('the issue DTO carries the three ids, in a read, a create and a list', async () => {
      const { db, f } = await world();
      const open = await makeCycle(db, f, f.teams.eng.id);
      const proj = await makeProject(db, f, [f.teams.eng.id]);
      const milestone = await makeMilestone(db, f, proj.id);
      const made = await create(db, f, 'member', {
        cycleId: open.id,
        projectId: proj.id,
        projectMilestoneId: milestone.id,
      });
      if (!made.ok) throw new Error('create refused');
      const plain = await makeIssue(db, f, f.teams.eng.id, 'Plain');
      const ids = { cycleId: open.id, projectId: proj.id, projectMilestoneId: milestone.id };

      const read = await getIssue(db.orm, await actorOf(db, f, 'member'), made.body.issue.id);
      expect(read.ok && read.value).toMatchObject(ids);
      const listed = await listIssues(db.orm, await actorOf(db, f, 'member'), {
        teamId: f.teams.eng.id,
        settleMs: 0,
      });
      if (!listed.ok) throw new Error('list refused');
      const byId = new Map(listed.value.issues.map((entry) => [entry.id, entry]));
      expect(byId.get(made.body.issue.id)).toMatchObject(ids);
      expect(byId.get(plain.id)).toMatchObject({
        cycleId: null,
        projectId: null,
        projectMilestoneId: null,
      });
    });

    it('the list takes cycleId and projectId filters', async () => {
      const { db, f } = await world();
      const open = await makeCycle(db, f, f.teams.eng.id);
      const proj = await makeProject(db, f, [f.teams.eng.id]);
      const inBoth = await makeIssue(db, f, f.teams.eng.id, 'Both', {
        cycleId: open.id,
        projectId: proj.id,
      });
      const cycleOnly = await makeIssue(db, f, f.teams.eng.id, 'Cycle only', { cycleId: open.id });
      const projectOnly = await makeIssue(db, f, f.teams.eng.id, 'Project only', {
        projectId: proj.id,
      });
      await makeIssue(db, f, f.teams.eng.id, 'Neither');
      const actor = await actorOf(db, f, 'member');
      const idsOf = async (options: Parameters<typeof listIssues>[2]) => {
        const result = await listIssues(db.orm, actor, { settleMs: 0, ...options });
        if (!result.ok) throw new Error(`list refused: ${result.code}`);
        return result.value.issues.map((entry) => entry.id).sort();
      };

      expect(await idsOf({ cycleId: open.id })).toEqual([inBoth.id, cycleOnly.id].sort());
      expect(await idsOf({ projectId: proj.id })).toEqual([inBoth.id, projectOnly.id].sort());
      expect(await idsOf({ cycleId: open.id, projectId: proj.id })).toEqual([inBoth.id]);
      const bad = await listIssues(db.orm, actor, { cycleId: 'nope' });
      expect(bad.ok ? 'listed' : bad.code).toBe('invalid_input');
    });

    it('Idempotency-Key replay with cycleId returns the first answer', async () => {
      const { db, f } = await world();
      const target = await makeIssue(db, f, f.teams.eng.id, 'Replayed');
      const open = await makeCycle(db, f, f.teams.eng.id);
      const other = await makeCycle(db, f, f.teams.eng.id);
      const opts = { idempotencyKey: `cycle-key-${++counter}` };

      const first = await update(db, f, 'member', target.id, { cycleId: open.id }, opts);
      expect(first.ok && !first.replayed).toBe(true);
      // The cycle closes, and the issue moves on, between the call and its retry.
      await db.orm.update(cycle).set({ completedAt: new Date() }).where(eq(cycle.id, open.id));
      await update(db, f, 'member', target.id, { cycleId: other.id });

      const replay = await update(db, f, 'member', target.id, { cycleId: open.id }, opts);
      expect(replay.ok && replay.replayed).toBe(true);
      if (!replay.ok || !first.ok) throw new Error('expected both calls to succeed');
      expect(replay.txid).toBe(first.txid);
      // The replay wrote nothing: the issue is where the later call left it.
      expect((await row(db, target.id)).cycleId).toBe(other.id);
      // The same key with another cycle is the reused-key refusal, not a new change.
      const reused = await update(db, f, 'member', target.id, { cycleId: other.id }, opts);
      expect(refusalOf(reused).code).toBe('idempotency_key_reused');
    });
  });

  describe('the integrator API stays as it was', () => {
    const harness = createV1Harness(getDb);

    it('GET /api/v1/issues/:id keys equal the committed schema keys (no cycleId, projectId or projectMilestoneId)', async () => {
      const s = await harness.setup();
      const open = await makeCycle(s.db, s.f, s.f.teams.eng.id);
      const proj = await makeProject(s.db, s.f, [s.f.teams.eng.id]);
      const target = await makeIssue(s.db, s.f, s.f.teams.eng.id, 'Planned in the app', {
        cycleId: open.id,
        projectId: proj.id,
      });

      const one = await s.call('GET', `/api/v1/issues/${target.id}`);
      expect(one.status).toBe(200);
      const schemaKeys = Object.keys(issueSchema.shape);
      expect(Object.keys(one.json.issue).sort()).toEqual([...schemaKeys].sort());

      const list = await s.call('GET', '/api/v1/issues', { query: { teamId: s.f.teams.eng.id } });
      for (const entry of list.json.issues) {
        expect(Object.keys(entry).every((key) => schemaKeys.includes(key))).toBe(true);
      }
      const made = await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'Over HTTP' },
        key: `v1-cycle-${++counter}`,
      });
      expect(Object.keys(made.json.issue).every((key) => schemaKeys.includes(key))).toBe(true);
      // The writes do not take the three fields either.
      for (const field of ['cycleId', 'projectId', 'projectMilestoneId']) {
        const refused = await s.call('PATCH', `/api/v1/issues/${target.id}`, {
          body: { [field]: null },
          key: `v1-cycle-${++counter}`,
        });
        expect(refused.status, field).toBe(400);
      }
    });
  });

  it.todo(
    '50 concurrent assigns to one cycle while the tick closes it: no issue is left in a closed cycle, no 40P01 or 40001 reaches the caller (enabled in D8, with the tick helper)',
  );

  describe('a team move (not offered by any call yet)', () => {
    it('a cycle belongs to one team: moving an issue to another team must clear cycle_id in the same statement', async () => {
      const { db, f } = await world();
      const open = await makeCycle(db, f, f.teams.eng.id);
      const [engBacklog] = await db.orm
        .select({ id: workflowState.id })
        .from(workflowState)
        .where(and(eq(workflowState.teamId, f.teams.eng.id), eq(workflowState.type, 'backlog')));
      const [opsBacklog] = await db.orm
        .select({ id: workflowState.id })
        .from(workflowState)
        .where(and(eq(workflowState.teamId, f.teams.ops.id), eq(workflowState.type, 'backlog')));
      if (!engBacklog || !opsBacklog) throw new Error('a team has no backlog state');
      // A bare row (no history, no followers), so only the cycle key can object to the move.
      const [bare] = await db.orm
        .insert(issue)
        .values({
          workspaceId: f.workspaceId,
          teamId: f.teams.eng.id,
          number: 9_001,
          title: 'Would move',
          stateId: engBacklog.id,
          creatorId: f.members.owner.id,
          cycleId: open.id,
        })
        .returning();
      if (!bare) throw new Error('issue insert returned no row');
      const move = { teamId: f.teams.ops.id, stateId: opsBacklog.id, number: 9_002 };

      // Leaving the cycle set is refused by the (team, cycle) key: a move that forgets it cannot commit.
      const failure = await db.orm
        .update(issue)
        .set(move)
        .where(eq(issue.id, bare.id))
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(pgErrorCode(failure)).toBe('23503');
      expect(databaseErrorInfo(failure).constraint).toBe('issue_cycle_fk');

      // Clearing it in the same statement moves the issue.
      await db.orm
        .update(issue)
        .set({ ...move, cycleId: null })
        .where(eq(issue.id, bare.id));
      expect(await row(db, bare.id)).toMatchObject({ teamId: f.teams.ops.id, cycleId: null });
    });
  });
});
