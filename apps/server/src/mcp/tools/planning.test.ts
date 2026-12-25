import { encodeCursor } from '@torch/mcp';
import {
  cycle,
  event,
  issue,
  project,
  projectUpdate,
  workflowState,
} from '@torch/shared/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createMilestone } from '../../projects/milestones.ts';
import { createProject } from '../../projects/service.ts';
import { deleteUpdate, postUpdate } from '../../projects/updates.ts';
import { actorOf, makeIssue, type Who } from '../../test/issue-helpers.ts';
import { asObject, type HandoffWorld, handoffWorld } from '../../test/mcp-handoff-world.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { spyOnPool } from '../../test/statement-spy.ts';
import { failed } from './failure.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[mcp/tools/planning.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

// biome-ignore lint/suspicious/noExplicitAny: a test reads fields of an answer it has just checked
type Item = Record<string, any>;

describe.skipIf(!databaseUrl)('planning tools: projects and cycles', () => {
  const getDb = useSharedDatabase();
  const worlds: HandoffWorld[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
  });
  async function world() {
    const w = await handoffWorld(getDb());
    worlds.push(w);
    return w;
  }
  const publicTeam = (w: HandoffWorld) => w.f.teams.eng;
  const privateTeam = (w: HandoffWorld) => w.f.teams.ops;

  async function makeProject(
    w: HandoffWorld,
    name: string,
    teamIds: string[],
    who: Who = 'owner',
  ): Promise<string> {
    const made = await createProject(w.db.orm, await actorOf(w.db, w.f, who, 'mcp'), {
      name,
      teamIds,
    });
    if (!made.ok) throw new Error(`setup: createProject refused: ${made.code}`);
    return made.value.id;
  }
  async function makeUpdate(w: HandoffWorld, projectId: string, body: string, who: Who = 'owner') {
    const made = await postUpdate(w.db.orm, await actorOf(w.db, w.f, who, 'mcp'), projectId, {
      health: 'on_track',
      body,
    });
    if (!made.ok) throw new Error(`setup: postUpdate refused: ${made.code}`);
    return made.value.id;
  }

  const updatesOf = (w: HandoffWorld, projectId: string) =>
    w.db.orm.select().from(projectUpdate).where(eq(projectUpdate.projectId, projectId));

  describe('project_list', () => {
    it('shows a project shared by a visible and a private team once, to a member of the visible team only', async () => {
      const w = await world();
      const shared = await makeProject(w, 'Shared plan', [publicTeam(w).id, privateTeam(w).id]);
      await makeProject(w, 'Secret plan', [privateTeam(w).id]);
      await makeIssue(
        w.db,
        w.f,
        privateTeam(w).id,
        'Hidden shared issue',
        { projectId: shared },
        'owner',
      );
      await makeUpdate(w, shared, 'The plan moves along.');

      // Somebody who sees both teams.
      const both = asObject(await w.call('member', 'project_list', { detail: true }));
      expect(both.items.filter((p: Item) => p.id === shared)).toHaveLength(1);
      const sharedItem = both.items.find((p: Item) => p.id === shared);
      expect(sharedItem.teams.map((t: Item) => t.key).sort()).toEqual(['ENG', 'OPS']);

      // Somebody who sees the public team only: the project once, the private team nowhere, the secret project not at all.
      for (const who of ['admin', 'guest', 'outsider'] as const) {
        const answer = await w.call(who, 'project_list', { detail: true, limit: 100 });
        expect(answer.isError, who).toBe(false);
        const text = JSON.stringify(answer.data);
        const mine = asObject(answer).items.filter((p: Item) => p.id === shared);
        expect(mine, who).toHaveLength(1);
        expect(mine[0].teams, who).toEqual([{ key: 'ENG' }]);
        expect(text, who).not.toContain(privateTeam(w).name);
        expect(text, who).not.toContain('Secret plan');
        expect(text, who).not.toContain(w.seeded.projects.private.name);
        expect(text, who).not.toContain('Hidden shared issue');
        expect(text, who).not.toContain('OPS');
      }
    });

    it('is compact by default; detail adds the summary and the latest update', async () => {
      const w = await world();
      const id = await makeProject(w, 'Detailed', [publicTeam(w).id]);
      await makeUpdate(w, id, 'First');
      await makeUpdate(w, id, 'Second');
      const plain = asObject(await w.call('owner', 'project_list', {})).items.find(
        (p: Item) => p.id === id,
      );
      expect(plain.summary).toBeUndefined();
      expect(plain.latestUpdate).toBeUndefined();
      expect(plain).toMatchObject({
        name: 'Detailed',
        status: 'backlog',
        health: 'on_track',
        lead: null,
        teams: [{ key: 'ENG' }],
        url: `http://app.example.test/projects/${id}`,
      });
      const full = asObject(await w.call('owner', 'project_list', { detail: true })).items.find(
        (p: Item) => p.id === id,
      );
      expect(full.summary).toBe('');
      expect(full.latestUpdate).toMatchObject({
        body: 'Second',
        health: 'on_track',
        deleted: false,
      });
    });

    it('pages without repeating or skipping a project, and filters by team and by status', async () => {
      const w = await world();
      const ids: string[] = [];
      for (let n = 0; n < 5; n++) ids.push(await makeProject(w, `Paged ${n}`, [publicTeam(w).id]));
      const opsOnly = await makeProject(w, 'Ops only', [privateTeam(w).id]);
      await w.db.orm
        .update(project)
        .set({ status: 'started' })
        .where(eq(project.id, ids[0] as string));
      await w.db.orm
        .update(project)
        .set({ status: 'paused' })
        .where(eq(project.id, ids[1] as string));

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = asObject(
          await w.call('owner', 'project_list', { limit: 2, ...(cursor ? { cursor } : {}) }),
        );
        seen.push(...page.items.map((p: Item) => p.id));
        cursor = page.nextCursor ?? undefined;
        if (!cursor) break;
      }
      expect(new Set(seen).size).toBe(seen.length);
      // The world has projects of its own: these five and the private one are among them, each once.
      const mine = [...ids, opsOnly];
      expect(seen.filter((id) => mine.includes(id)).sort()).toEqual([...mine].sort());

      const started = asObject(
        await w.call('owner', 'project_list', { status: ['started', 'paused'] }),
      );
      expect(started.items.map((p: Item) => p.id).sort()).toEqual([ids[0], ids[1]].sort());
      const byTeam = asObject(await w.call('owner', 'project_list', { team: 'OPS', limit: 100 }));
      expect(byTeam.items.map((p: Item) => p.id)).toContain(opsOnly);
      expect(byTeam.items.map((p: Item) => p.id)).not.toContain(ids[0]);
      // A team the person does not see is not a filter: it does not exist for them.
      const hidden = await w.call('admin', 'project_list', { team: 'OPS' });
      expect(hidden).toMatchObject({ isError: true, data: { error: 'not_found' } });
    });

    it('reads a page in a fixed number of statements, however many projects it holds', async () => {
      const w = await world();
      const statements = async () => {
        const spy = spyOnPool(w.db.pool);
        try {
          const answer = await w.call('member', 'project_list', { detail: true, limit: 100 });
          expect(answer.isError).toBe(false);
          return spy.statements.length;
        } finally {
          spy.stop();
        }
      };
      // One project with an update already: the people of the page are read in two statements, however many there are.
      await makeUpdate(w, await makeProject(w, 'Counted first', [publicTeam(w).id]), 'First');
      await statements();
      const few = await statements();
      for (let n = 0; n < 12; n++) {
        const id = await makeProject(w, `Counted ${n}`, [publicTeam(w).id, privateTeam(w).id]);
        await makeUpdate(w, id, `Update ${n}`);
      }
      expect(await statements()).toBe(few);
    });

    it('refuses a cursor that is not ours, however it looks, as invalid input', async () => {
      const w = await world();
      const id = '6f1c2f56-3a53-4c6b-9a07-5d3b6a6b0e11';
      for (const cursor of [
        'not a cursor',
        '%%%',
        Buffer.from('nope').toString('base64url'),
        encodeCursor('text'),
        encodeCursor({ u: '2026-02-30T10:00:00.000000Z', i: id }),
        encodeCursor({ u: '2026-12-24T10:00:00.000000Z', i: 'not-an-id' }),
        encodeCursor({ u: '2026-12-24T10:00:00.000000Z', i: id, extra: 1 }),
        // The cursor of the service itself is not one of the tool's.
        Buffer.from(`2026-12-24T10:00:00.000000Z|${id}`).toString('base64url'),
      ]) {
        const answer = await w.call('owner', 'project_list', { cursor });
        expect(answer, cursor).toMatchObject({ isError: true, data: { error: 'invalid_input' } });
      }
    });

    it('refuses a NUL character in a text as invalid input', async () => {
      const w = await world();
      expect(await w.call('owner', 'project_list', { team: 'EN\u0000G' })).toMatchObject({
        isError: true,
        data: { error: 'invalid_input' },
      });
    });
  });

  describe('project_get', () => {
    it('answers the project with its text, people, milestones and five latest updates, newest first', async () => {
      const w = await world();
      const id = await makeProject(w, 'Everything', [publicTeam(w).id]);
      const owner = await actorOf(w.db, w.f, 'owner', 'mcp');
      const milestone = await createMilestone(w.db.orm, owner, id, {
        name: 'Beta',
        targetDate: '2027-02-01',
      });
      if (!milestone.ok) throw new Error('setup: milestone');
      for (let n = 1; n <= 7; n++) await makeUpdate(w, id, `Update ${n}`);
      const deleted = await makeUpdate(w, id, 'Update 8');
      await deleteUpdate(w.db.orm, owner, deleted);

      const got = asObject(await w.call('member', 'project_get', { project: id }));
      expect(got).toMatchObject({
        id,
        name: 'Everything',
        content: '',
        teams: [{ key: 'ENG' }],
        milestones: [{ name: 'Beta', targetDate: '2027-02-01', issues: 0, done: 0 }],
        canEdit: true,
        progress: { issues: 0, done: 0 },
      });
      expect(got.updates).toHaveLength(5);
      // The newest first; a deleted update stays as a blank tombstone, as in the app.
      expect(got.updates.map((u: Item) => u.body)).toEqual([
        '',
        'Update 7',
        'Update 6',
        'Update 5',
        'Update 4',
      ]);
      expect(got.updates[0]).toMatchObject({ deleted: true });
      expect(got.updates[1]).toMatchObject({
        deleted: false,
        author: { id: w.f.members.owner.id },
      });
    });

    it('counts only the issues of the teams the person sees, and names no private team, cycle or issue', async () => {
      const w = await world();
      const shared = await makeProject(w, 'Mixed', [publicTeam(w).id, privateTeam(w).id]);
      await makeIssue(w.db, w.f, publicTeam(w).id, 'Visible work', { projectId: shared }, 'owner');
      await makeIssue(w.db, w.f, privateTeam(w).id, 'Private work', { projectId: shared }, 'owner');
      await makeUpdate(w, shared, 'On it');
      const both = asObject(await w.call('owner', 'project_get', { project: shared }));
      expect(both.progress.issues).toBe(2);
      const one = await w.call('admin', 'project_get', { project: shared });
      expect(one.isError).toBe(false);
      const data = asObject(one);
      expect(data.progress.issues).toBe(1);
      expect(data.teams).toEqual([{ key: 'ENG' }]);
      expect(data.canEdit).toBe(false);
      const text = JSON.stringify(data);
      for (const hidden of ['Private work', privateTeam(w).name, 'OPS']) {
        expect(text).not.toContain(hidden);
      }
    });

    it('is not_found for a project the person cannot see, a missing one and a malformed id alike', async () => {
      const w = await world();
      const secret = await makeProject(w, 'Secret plan', [privateTeam(w).id]);
      const answers = [
        await w.call('guest', 'project_get', { project: secret }),
        await w.call('guest', 'project_get', { project: '6f1c2f56-3a53-4c6b-9a07-5d3b6a6b0e11' }),
        await w.call('guest', 'project_get', { project: 'nope' }),
      ];
      for (const answer of answers) {
        expect(answer.isError).toBe(true);
        expect(answer.data).toEqual(answers[0]?.data);
        expect(asObject(answer).error).toBe('not_found');
      }
      expect(JSON.stringify(answers)).not.toContain('Secret plan');
    });
  });

  describe('project_update_post', () => {
    it('writes the update with the client name, and the project takes its health', async () => {
      const w = await world();
      const id = await makeProject(w, 'Reporting', [publicTeam(w).id]);
      const answer = await w.call('member', 'project_update_post', {
        project: id,
        health: 'at_risk',
        body: 'The **vendor** is late.',
      });
      expect(answer.isError).toBe(false);
      const posted = asObject(answer);
      expect(posted).toMatchObject({
        project: { id },
        update: {
          health: 'at_risk',
          body: 'The **vendor** is late.',
          author: { id: w.f.members.member.id },
          deleted: false,
        },
      });
      const [row] = await w.db.orm
        .select()
        .from(projectUpdate)
        .where(eq(projectUpdate.id, posted.update.id));
      expect(row).toMatchObject({
        projectId: id,
        authorId: w.f.members.member.id,
        health: 'at_risk',
      });
      const [stored] = await w.db.orm.select().from(project).where(eq(project.id, id));
      expect(stored?.health).toBe('at_risk');
      const events = await w.db.orm
        .select()
        .from(event)
        .where(and(eq(event.type, 'project.update_posted'), eq(event.subjectId, id)));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ client: 'mcp', clientName: 'World member' });
      const shown = asObject(await w.call('member', 'project_get', { project: id }));
      expect(shown.health).toBe('at_risk');
      expect(shown.updates[0].id).toBe(posted.update.id);
    });

    it('a guest cannot post on a project they cannot see (not_found), nor on one they see (forbidden)', async () => {
      const w = await world();
      const secret = await makeProject(w, 'Secret plan', [privateTeam(w).id]);
      const open = await makeProject(w, 'Open plan', [publicTeam(w).id]);
      const input = { health: 'on_track', body: 'Hello' };
      const hidden = await w.call('guest', 'project_update_post', { project: secret, ...input });
      const missing = await w.call('guest', 'project_update_post', {
        project: '6f1c2f56-3a53-4c6b-9a07-5d3b6a6b0e11',
        ...input,
      });
      expect(hidden).toMatchObject({ isError: true, data: { error: 'not_found' } });
      expect(hidden.data).toEqual(missing.data);
      expect(
        await w.call('guest', 'project_update_post', { project: open, ...input }),
      ).toMatchObject({
        isError: true,
        data: { error: 'forbidden' },
      });
      expect(await updatesOf(w, open)).toHaveLength(0);
      expect(await updatesOf(w, secret)).toHaveLength(0);
    });

    it('a person who sees one team of a project, not all of them, may read it and not post', async () => {
      const w = await world();
      const shared = await makeProject(w, 'Mixed', [publicTeam(w).id, privateTeam(w).id]);
      const answer = await w.call('admin', 'project_update_post', {
        project: shared,
        health: 'on_track',
        body: 'Hi',
      });
      expect(answer).toMatchObject({ isError: true, data: { error: 'forbidden' } });
      expect(JSON.stringify(answer.data)).not.toContain(privateTeam(w).name);
    });

    it('posts once for one idempotency_key, and refuses the key with another text', async () => {
      const w = await world();
      const id = await makeProject(w, 'Retried', [publicTeam(w).id]);
      const input = { project: id, health: 'on_track', body: 'Same', idempotency_key: 'retry-1' };
      const first = asObject(await w.call('member', 'project_update_post', input));
      const second = asObject(await w.call('member', 'project_update_post', input));
      expect(second.update.id).toBe(first.update.id);
      expect(await updatesOf(w, id)).toHaveLength(1);
      const other = await w.call('member', 'project_update_post', { ...input, body: 'Different' });
      expect(other).toMatchObject({ isError: true, data: { error: 'idempotency_key_reused' } });
    });

    it('refuses a NUL character in any text as invalid input, and writes nothing', async () => {
      const w = await world();
      const id = await makeProject(w, 'Strict', [publicTeam(w).id]);
      for (const input of [
        { project: id, health: 'on_track', body: 'a\u0000b' },
        { project: id, health: 'on_track', body: 'x', idempotency_key: 'k\u0000' },
        { project: `${id}\u0000`, health: 'on_track', body: 'x' },
      ]) {
        const answer = await w.call('owner', 'project_update_post', input);
        expect(answer, JSON.stringify(input).slice(0, 60)).toMatchObject({
          isError: true,
          data: { error: 'invalid_input' },
        });
      }
      expect(await updatesOf(w, id)).toHaveLength(0);
    });

    it('turns away a health that is not one, and a text that is too long, before any service runs', async () => {
      const w = await world();
      const id = await makeProject(w, 'Strict', [publicTeam(w).id]);
      const client = await w.clientOf('owner');
      for (const input of [
        { project: id, health: 'great', body: 'x' },
        { project: id, body: 'x' },
        { project: id, health: 'on_track', body: 'x'.repeat(20_001) },
      ]) {
        const answer = await client.callTool({ name: 'project_update_post', arguments: input });
        expect(answer.isError, JSON.stringify(input).slice(0, 60)).toBe(true);
      }
      expect(await updatesOf(w, id)).toHaveLength(0);
    });
  });

  describe('cycles', () => {
    async function makeCycles(w: HandoffWorld, teamId: string) {
      const base = Date.now();
      const rows = await w.db.orm
        .insert(cycle)
        .values([
          {
            workspaceId: w.f.workspaceId,
            teamId,
            number: 10,
            name: 'Past one',
            startsAt: new Date(base - 28 * 86_400_000),
            endsAt: new Date(base - 14 * 86_400_000),
            startedAt: new Date(base - 28 * 86_400_000),
            completedAt: new Date(base - 14 * 86_400_000),
            timezone: 'UTC',
          },
          {
            workspaceId: w.f.workspaceId,
            teamId,
            number: 11,
            name: null,
            startsAt: new Date(base - 7 * 86_400_000),
            endsAt: new Date(base + 7 * 86_400_000),
            startedAt: new Date(base - 7 * 86_400_000),
            timezone: 'UTC',
          },
          {
            workspaceId: w.f.workspaceId,
            teamId,
            number: 12,
            name: 'Next',
            startsAt: new Date(base + 7 * 86_400_000),
            endsAt: new Date(base + 21 * 86_400_000),
            timezone: 'UTC',
          },
        ])
        .returning();
      return rows as [(typeof rows)[number], (typeof rows)[number], (typeof rows)[number]];
    }

    it('cycle_list takes a scope, oldest first, with the progress of each cycle', async () => {
      const w = await world();
      const [past, current, next] = await makeCycles(w, publicTeam(w).id);
      const open = await w.db.orm
        .select()
        .from(workflowState)
        .where(
          and(eq(workflowState.teamId, publicTeam(w).id), eq(workflowState.type, 'completed')),
        );
      const doneState = open[0];
      if (!doneState) throw new Error('setup: no completed state');
      await makeIssue(w.db, w.f, publicTeam(w).id, 'Open one', { cycleId: current.id });
      const finished = await makeIssue(w.db, w.f, publicTeam(w).id, 'Done one', {
        cycleId: current.id,
      });
      await w.db.orm
        .update(issue)
        .set({ stateId: doneState.id, completedAt: new Date() })
        .where(eq(issue.id, finished.id));

      const scoped = async (scope?: string) =>
        asObject(await w.call('member', 'cycle_list', { team: 'ENG', ...(scope ? { scope } : {}) }))
          .items.map((c: Item) => c.id)
          // The world has an upcoming cycle in this team too.
          .filter((id: string) => id !== w.seeded.cycles.public.id);
      expect(await scoped()).toEqual([current.id]);
      expect(await scoped('current')).toEqual([current.id]);
      expect(await scoped('upcoming')).toEqual([next.id]);
      expect(await scoped('past')).toEqual([past.id]);
      expect(await scoped('all')).toEqual([past.id, current.id, next.id]);

      const items = asObject(
        await w.call('member', 'cycle_list', { team: 'ENG', scope: 'all' }),
      ).items.filter((c: Item) => c.id !== w.seeded.cycles.public.id);
      expect(items[1]).toMatchObject({
        id: current.id,
        number: 11,
        name: null,
        state: 'active',
        progress: { total: 2, done: 1 },
        url: `http://app.example.test/teams/ENG/cycles/11`,
      });
      expect(items[0]).toMatchObject({ number: 10, name: 'Past one', state: 'completed' });
      expect(items[2]).toMatchObject({
        number: 12,
        state: 'upcoming',
        progress: { total: 0, done: 0 },
      });
    });

    it('cycle_list of a private team for a non-member is not_found, the same as a team that is not there', async () => {
      const w = await world();
      await makeCycles(w, privateTeam(w).id);
      const hidden = await w.call('admin', 'cycle_list', { team: privateTeam(w).id });
      const missing = await w.call('admin', 'cycle_list', {
        team: '6f1c2f56-3a53-4c6b-9a07-5d3b6a6b0e11',
      });
      const byKey = await w.call('admin', 'cycle_list', { team: 'OPS' });
      for (const answer of [hidden, missing, byKey]) {
        expect(answer).toMatchObject({ isError: true, data: { error: 'not_found' } });
        expect(answer.data).toEqual(hidden.data);
      }
      expect((await w.call('member', 'cycle_list', { team: 'OPS', scope: 'all' })).isError).toBe(
        false,
      );
    });

    /** `count` issues in the cycle, made in one statement (the tool reads many; making them one by one would take minutes). */
    async function fill(
      w: HandoffWorld,
      teamId: string,
      cycleId: string,
      count: number,
      first = 1000,
    ) {
      const [state] = await w.db.orm
        .select()
        .from(workflowState)
        .where(and(eq(workflowState.teamId, teamId), eq(workflowState.type, 'unstarted')));
      if (!state) throw new Error('setup: no state');
      await w.db.orm.insert(issue).values(
        Array.from({ length: count }, (_, n) => ({
          workspaceId: w.f.workspaceId,
          teamId,
          number: first + n,
          title: `Bulk ${first + n}`,
          stateId: state.id,
          creatorId: w.f.members.owner.id,
          cycleId,
        })),
      );
    }

    it('cycle_get truncates at 250', async () => {
      const w = await world();
      const [, current] = await makeCycles(w, publicTeam(w).id);
      await fill(w, publicTeam(w).id, current.id, 260);
      const answer = asObject(await w.call('member', 'cycle_get', { cycle: current.id }));
      expect(answer.issues).toHaveLength(250);
      expect(answer.truncated).toBe(true);
      expect(answer.progress).toEqual({ total: 260, done: 0 });
      expect(answer.stats.remaining).toBe(260);

      const small = await makeCycles(w, privateTeam(w).id);
      await fill(w, privateTeam(w).id, small[1].id, 3);
      const few = asObject(await w.call('member', 'cycle_get', { cycle: small[1].id }));
      expect(few.issues).toHaveLength(3);
      expect(few.truncated).toBe(false);
    });

    it('cycle_get reads its issues in one bounded query, not one read per issue', async () => {
      const w = await world();
      const [, current] = await makeCycles(w, publicTeam(w).id);
      await fill(w, publicTeam(w).id, current.id, 5);
      // Issues in projects: the names are read for the whole page at once, not one project (or one issue) at a time.
      const spread = async (projects: number) => {
        const ids = [];
        for (let n = 0; n < projects; n++) {
          ids.push(await makeProject(w, `Spread ${n}`, [publicTeam(w).id]));
        }
        const rows = await w.db.orm
          .select({ id: issue.id })
          .from(issue)
          .where(eq(issue.cycleId, current.id));
        for (const [n, projectId] of ids.entries()) {
          await w.db.orm
            .update(issue)
            .set({ projectId })
            .where(
              inArray(
                issue.id,
                rows.filter((_, at) => at % ids.length === n).map((row) => row.id),
              ),
            );
        }
      };
      const countStatements = async () => {
        const spy = spyOnPool(w.db.pool);
        try {
          const answer = await w.call('member', 'cycle_get', { cycle: current.id, detail: true });
          expect(answer.isError).toBe(false);
          return { statements: spy.statements.length, issues: asObject(answer).issues as Item[] };
        } finally {
          spy.stop();
        }
      };
      await spread(2);
      await countStatements();
      const few = await countStatements();
      expect(few.issues).toHaveLength(5);
      await fill(w, publicTeam(w).id, current.id, 255, 2000);
      await spread(10);
      const many = await countStatements();
      expect(many.issues).toHaveLength(250);
      expect(new Set(many.issues.map((issue) => issue.project?.name)).size).toBe(10);
      expect(many.statements).toBe(few.statements);
      expect(many.statements).toBeLessThan(40);
    });

    it('cycle_get lists the issues of its team that are not archived, and answers the numbers of the cycle', async () => {
      const w = await world();
      const [, current] = await makeCycles(w, publicTeam(w).id);
      const kept = await makeIssue(w.db, w.f, publicTeam(w).id, 'Kept', { cycleId: current.id });
      const archived = await makeIssue(w.db, w.f, publicTeam(w).id, 'Archived', {
        cycleId: current.id,
      });
      await w.db.orm.update(issue).set({ archivedAt: new Date() }).where(eq(issue.id, archived.id));
      const answer = asObject(await w.call('guest', 'cycle_get', { cycle: current.id }));
      expect(answer).toMatchObject({
        id: current.id,
        number: 11,
        state: 'active',
        team: { key: 'ENG' },
        truncated: false,
        stats: { unit: 'count', completed: 0 },
      });
      expect(answer.issues.map((i: Item) => i.ref)).toEqual([`ENG-${kept.number}`]);
      expect(answer.issues[0].description).toBeUndefined();
      const detailed = asObject(
        await w.call('guest', 'cycle_get', { cycle: current.id, detail: true }),
      );
      expect(detailed.issues[0]).toMatchObject({ description: '', labels: [], project: null });
    });

    it('cycle_get of a cycle the person cannot see is not_found, like one that is not there', async () => {
      const w = await world();
      const [, current] = await makeCycles(w, privateTeam(w).id);
      await makeIssue(w.db, w.f, privateTeam(w).id, 'Private cycle issue', { cycleId: current.id });
      const hidden = await w.call('guest', 'cycle_get', { cycle: current.id });
      const missing = await w.call('guest', 'cycle_get', {
        cycle: '6f1c2f56-3a53-4c6b-9a07-5d3b6a6b0e11',
      });
      expect(hidden).toMatchObject({ isError: true, data: { error: 'not_found' } });
      expect(hidden.data).toEqual(missing.data);
      expect(JSON.stringify(hidden)).not.toContain('Private cycle issue');
    });
  });

  describe('refusals of the services reach the client unchanged', () => {
    it('a team that is being moved in refuses with team_moving and its own words', () => {
      const answer = failed({ code: 'team_moving' });
      expect(answer).toMatchObject({ ok: false, error: 'team_moving' });
      expect(answer.message.length).toBeGreaterThan(10);
      expect(answer.message).not.toBe('The request was refused.');
    });
  });
});
