import { issueTemplate, member, team, teamMember, workflowState } from '@torch/shared/db/schema';
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import { MAX_TEMPLATES_PER_TEAM, type TemplateDto } from '@torch/shared/templates';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, newLabel, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createTemplate, deleteTemplate, listTemplates, updateTemplate } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[templates/service.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

/** The success of a call, or a test failure that names the refusal. */
function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string; message?: string };
    throw new Error(`refused: ${refused.status} ${refused.code} ${refused.message ?? ''}`);
  }
  return result as Extract<T, { ok: true }>;
}

const UNKNOWN = '99999999-9999-4999-8999-999999999999';

describe.skipIf(!databaseUrl)('issue template service', () => {
  const getDb = useSharedDatabase();

  /**
   * The layout: ENG is public with the owner, admin, member and guest; OPS is private with the owner and the member;
   * SOLO is public with the owner alone. The outsider is an active member of no team. Another workspace holds the layout too.
   */
  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const other = await createWorkspaceFixture(db.orm);
    const [solo] = await db.orm
      .insert(team)
      .values({ workspaceId: f.workspaceId, key: 'SOLO', name: 'Solo' })
      .returning();
    if (!solo) throw new Error('team insert returned no row');
    await db.orm.insert(workflowState).values(
      defaultWorkflowStates().map((state) => ({
        workspaceId: f.workspaceId,
        teamId: solo.id,
        ...state,
      })),
    );
    await db.orm
      .insert(teamMember)
      .values({ workspaceId: f.workspaceId, teamId: solo.id, memberId: f.members.owner.id });

    const as = async (who: Who) => actorOf(db, f, who);
    const create = async (who: Who, teamId: string, name: string, fields: unknown = {}) =>
      createTemplate(db.orm, await as(who), { name, teamId, fields });
    const made = async (teamId: string, name: string, fields: unknown = {}) =>
      got(await create('owner', teamId, name, fields)).value;
    const list = async (who: Who, options: { teamId?: string } = {}) =>
      listTemplates(db.orm, await as(who), options);
    const names = async (who: Who, options: { teamId?: string } = {}) =>
      got(await list(who, options)).value.map((template) => template.name);
    return { db, f, other, solo, as, create, made, list, names };
  }

  type World = Awaited<ReturnType<typeof world>>;

  describe('who may use the templates of a team', () => {
    const SEES: [Who, 'eng' | 'ops' | 'solo', boolean][] = [
      ['owner', 'eng', true],
      ['admin', 'eng', true],
      ['member', 'eng', true],
      ['guest', 'eng', true],
      ['owner', 'ops', true],
      ['admin', 'ops', false],
      ['member', 'ops', true],
      ['guest', 'ops', false],
      ['owner', 'solo', true],
      ['admin', 'solo', true],
      ['member', 'solo', true],
      ['guest', 'solo', false],
    ];

    it.each(SEES)('%s asking for the templates of %s: sees them = %s', async (who, where, sees) => {
      const w = await world();
      const teamId = where === 'solo' ? w.solo.id : w.f.teams[where].id;
      await w.made(teamId, 'Bug report');

      const result = await w.list(who, { teamId });

      if (sees) expect(got(result).value.map((template) => template.name)).toEqual(['Bug report']);
      else expect(result).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    });

    it('lists, without a team, the templates of every team the person can see and no other', async () => {
      const w = await world();
      await w.made(w.f.teams.eng.id, 'Eng one');
      await w.made(w.f.teams.ops.id, 'Ops one');
      await w.made(w.solo.id, 'Solo one');

      expect(await w.names('owner')).toEqual(['Eng one', 'Ops one', 'Solo one']);
      expect(await w.names('admin')).toEqual(['Eng one', 'Solo one']);
      expect(await w.names('member')).toEqual(['Eng one', 'Ops one', 'Solo one']);
      expect(await w.names('guest')).toEqual(['Eng one']);
    });

    it('sorts by name, case apart, and answers an id, a team, a name, fields and two dates', async () => {
      const w = await world();
      await w.made(w.f.teams.eng.id, 'beta');
      await w.made(w.f.teams.eng.id, 'Alpha', { priority: 2 });

      const { value } = got(await w.list('member', { teamId: w.f.teams.eng.id }));

      expect(value.map((template) => template.name)).toEqual(['Alpha', 'beta']);
      expect(Object.keys(value[0] ?? {}).sort()).toEqual([
        'createdAt',
        'fields',
        'id',
        'name',
        'teamId',
        'updatedAt',
      ]);
      expect(value[0]).toMatchObject({
        teamId: w.f.teams.eng.id,
        name: 'Alpha',
        fields: { priority: 2 },
      });
    });

    it('is 404 for a team that is not an id, one that does not exist and one of another workspace', async () => {
      const w = await world();

      for (const teamId of ['not-a-uuid', UNKNOWN, w.other.teams.eng.id]) {
        expect(await w.list('owner', { teamId })).toMatchObject({
          ok: false,
          status: 404,
          code: 'not_found',
        });
      }
    });

    it('never lists a template of another workspace, nor a row with no team', async () => {
      const w = await world();
      await w.made(w.f.teams.eng.id, 'Mine');
      await w.db.orm.insert(issueTemplate).values([
        { workspaceId: w.f.workspaceId, teamId: null, name: 'No team', fields: {} },
        {
          workspaceId: w.other.workspaceId,
          teamId: w.other.teams.eng.id,
          name: 'Foreign',
          fields: {},
        },
      ]);

      expect(await w.names('owner')).toEqual(['Mine']);
    });

    it('is gone for a person removed from a private team, on the next request', async () => {
      const w = await world();
      await w.made(w.f.teams.ops.id, 'Private one');
      expect(await w.names('member', { teamId: w.f.teams.ops.id })).toEqual(['Private one']);

      await w.db.orm
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.teamId, w.f.teams.ops.id),
            eq(teamMember.memberId, w.f.members.member.id),
          ),
        );

      expect(await w.list('member', { teamId: w.f.teams.ops.id })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await w.names('member')).toEqual([]);
    });

    it('is 401 for a person deactivated after the request began', async () => {
      const w = await world();
      const asker = await w.as('member');
      await w.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, w.f.members.member.id));

      expect(await listTemplates(w.db.orm, asker, {})).toMatchObject({ ok: false, status: 401 });
    });
  });

  describe('who may manage the templates of a team', () => {
    // Status of create, update and delete for each role: a visible team a role may not manage is 403, an invisible one 404.
    const MANAGE: [Who, 'eng' | 'ops' | 'solo', 'ok' | 403 | 404][] = [
      ['owner', 'eng', 'ok'],
      ['admin', 'eng', 'ok'],
      ['member', 'eng', 403],
      ['guest', 'eng', 403],
      ['owner', 'ops', 'ok'],
      ['admin', 'ops', 404],
      ['member', 'ops', 403],
      ['guest', 'ops', 404],
      ['owner', 'solo', 'ok'],
      ['admin', 'solo', 'ok'],
      ['member', 'solo', 403],
      ['guest', 'solo', 404],
    ];
    const teamOf = (w: World, where: 'eng' | 'ops' | 'solo') =>
      where === 'solo' ? w.solo.id : w.f.teams[where].id;
    const expectOutcome = (
      result: { ok: boolean; status?: number },
      expected: 'ok' | 403 | 404,
    ) => {
      if (expected === 'ok') expect(result.ok).toBe(true);
      else expect(result).toMatchObject({ ok: false, status: expected });
    };

    it.each(MANAGE)('%s creating in %s: %s', async (who, where, expected) => {
      const w = await world();

      expectOutcome(await w.create(who, teamOf(w, where), 'New'), expected);
    });

    it.each(MANAGE)('%s updating in %s: %s', async (who, where, expected) => {
      const w = await world();
      const template = await w.made(teamOf(w, where), 'Old');

      const result = await updateTemplate(w.db.orm, await w.as(who), template.id, {
        name: 'Renamed',
      });

      expectOutcome(result, expected);
    });

    it.each(MANAGE)('%s deleting in %s: %s', async (who, where, expected) => {
      const w = await world();
      const template = await w.made(teamOf(w, where), 'Old');

      const result = await deleteTemplate(w.db.orm, await w.as(who), template.id);

      expectOutcome(result, expected);
    });

    it('is 404 for a team that is not an id, one that does not exist and one of another workspace', async () => {
      const w = await world();

      for (const teamId of [UNKNOWN, w.other.teams.eng.id]) {
        expect(await w.create('owner', teamId, 'New')).toMatchObject({
          ok: false,
          status: 404,
          code: 'not_found',
        });
      }
      expect(await w.create('owner', 'not-a-uuid', 'New')).toMatchObject({
        ok: false,
        status: 400,
        code: 'invalid_input',
      });
    });

    it('is 404 to update or delete a template that does not exist or belongs to another workspace', async () => {
      const w = await world();
      const [foreign] = await w.db.orm
        .insert(issueTemplate)
        .values({
          workspaceId: w.other.workspaceId,
          teamId: w.other.teams.eng.id,
          name: 'Foreign',
          fields: {},
        })
        .returning();
      if (!foreign) throw new Error('insert returned no row');
      const owner = await w.as('owner');

      for (const id of ['not-a-uuid', UNKNOWN, foreign.id]) {
        expect(await updateTemplate(w.db.orm, owner, id, { name: 'X' })).toMatchObject({
          ok: false,
          status: 404,
          code: 'not_found',
        });
        expect(await deleteTemplate(w.db.orm, owner, id)).toMatchObject({
          ok: false,
          status: 404,
          code: 'not_found',
        });
      }
    });

    it('is 404 to update or delete a row with no team', async () => {
      const w = await world();
      const [orphan] = await w.db.orm
        .insert(issueTemplate)
        .values({ workspaceId: w.f.workspaceId, teamId: null, name: 'Orphan', fields: {} })
        .returning();
      if (!orphan) throw new Error('insert returned no row');
      const owner = await w.as('owner');

      expect(await updateTemplate(w.db.orm, owner, orphan.id, { name: 'X' })).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await deleteTemplate(w.db.orm, owner, orphan.id)).toMatchObject({
        ok: false,
        status: 404,
      });
    });
  });

  describe('what a template may point at', () => {
    const refused = (result: unknown, field: string) =>
      expect(result).toMatchObject({
        ok: false,
        status: 400,
        code: 'invalid_input',
        details: { field },
      });

    it('refuses a state of another team, naming the field only', async () => {
      const w = await world();

      const result = await w.create('owner', w.f.teams.eng.id, 'T', {
        stateId: w.f.states.ops.started.id,
      });

      refused(result, 'fields.stateId');
      expect(JSON.stringify(result)).not.toContain(w.f.states.ops.started.id);
    });

    it('refuses an archived state and a state that does not exist', async () => {
      const w = await world();
      await w.db.pool.query('update workflow_state set archived_at = now() where id = $1', [
        w.f.states.eng.started.id,
      ]);

      refused(
        await w.create('owner', w.f.teams.eng.id, 'T', { stateId: w.f.states.eng.started.id }),
        'fields.stateId',
      );
      refused(
        await w.create('owner', w.f.teams.eng.id, 'T', { stateId: UNKNOWN }),
        'fields.stateId',
      );
    });

    it('accepts a state of the team', async () => {
      const w = await world();

      const created = got(
        await w.create('owner', w.f.teams.eng.id, 'T', { stateId: w.f.states.eng.started.id }),
      );

      expect(created.value.fields).toEqual({ stateId: w.f.states.eng.started.id });
    });

    it('refuses a label of another team, an archived label, a group and one of another workspace', async () => {
      const w = await world();
      const opsLabel = await newLabel(w.db, w.f, 'ops only', { teamId: w.f.teams.ops.id });
      const archived = await newLabel(w.db, w.f, 'old', { archivedAt: new Date() });
      const group = await newLabel(w.db, w.f, 'group', { isGroup: true });
      const foreign = await newLabel(w.db, w.other, 'foreign');

      for (const id of [opsLabel.id, archived.id, group.id, foreign.id, UNKNOWN]) {
        refused(
          await w.create('owner', w.f.teams.eng.id, 'T', { labelIds: [id] }),
          'fields.labelIds',
        );
      }
    });

    it('accepts a label of the workspace and one of the team, kept once each', async () => {
      const w = await world();
      const workspaceLabel = await newLabel(w.db, w.f, 'everywhere');
      const teamLabel = await newLabel(w.db, w.f, 'eng only', { teamId: w.f.teams.eng.id });

      const created = got(
        await w.create('owner', w.f.teams.eng.id, 'T', {
          labelIds: [workspaceLabel.id, teamLabel.id, workspaceLabel.id],
        }),
      );

      expect(created.value.fields.labelIds).toEqual([workspaceLabel.id, teamLabel.id]);
    });

    it('refuses a deactivated assignee, a person of another workspace and one that does not exist', async () => {
      const w = await world();
      const gone = await addMember(w.db.orm, w.f.workspaceId, 'member');
      await w.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, gone.id));

      for (const id of [gone.id, w.other.members.owner.id, UNKNOWN]) {
        refused(
          await w.create('owner', w.f.teams.eng.id, 'T', { assigneeId: id }),
          'fields.assigneeId',
        );
      }
    });

    it('refuses an assignee who left the team, and a guest outside it', async () => {
      const w = await world();
      const stray = await addMember(w.db.orm, w.f.workspaceId, 'guest');
      expect(
        got(await w.create('owner', w.f.teams.ops.id, 'T', { assigneeId: w.f.members.member.id }))
          .ok,
      ).toBe(true);
      await w.db.orm
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.teamId, w.f.teams.ops.id),
            eq(teamMember.memberId, w.f.members.member.id),
          ),
        );

      refused(
        await w.create('owner', w.f.teams.ops.id, 'T2', { assigneeId: w.f.members.member.id }),
        'fields.assigneeId',
      );
      refused(
        await w.create('owner', w.f.teams.eng.id, 'T3', { assigneeId: stray.id }),
        'fields.assigneeId',
      );
    });

    it('accepts a member who can see the public team without belonging to it, and clears with null', async () => {
      const w = await world();

      const created = got(
        await w.create('owner', w.f.teams.eng.id, 'T', {
          assigneeId: w.f.members.outsider.id,
          estimate: null,
        }),
      );

      expect(created.value.fields).toEqual({ assigneeId: w.f.members.outsider.id, estimate: null });
      expect(
        got(await w.create('owner', w.f.teams.eng.id, 'T2', { assigneeId: null })).value.fields,
      ).toEqual({ assigneeId: null });
    });

    it('checks an update against the team of the template, and only the fields it sends', async () => {
      const w = await world();
      const template = await w.made(w.f.teams.eng.id, 'T', {
        stateId: w.f.states.eng.started.id,
      });
      const owner = await w.as('owner');
      await w.db.pool.query('update workflow_state set archived_at = now() where id = $1', [
        w.f.states.eng.started.id,
      ]);

      // A rename does not re-check what was stored; new fields are checked.
      expect(got(await updateTemplate(w.db.orm, owner, template.id, { name: 'Renamed' })).ok).toBe(
        true,
      );
      refused(
        await updateTemplate(w.db.orm, owner, template.id, {
          fields: { stateId: w.f.states.ops.started.id },
        }),
        'fields.stateId',
      );
    });
  });

  describe('what the person who reads sees', () => {
    it('gives a guest a template without an assignee they cannot see', async () => {
      const w = await world();
      await w.made(w.f.teams.eng.id, 'Needs the outsider', {
        assigneeId: w.f.members.outsider.id,
        priority: 1,
      });
      await w.made(w.f.teams.eng.id, 'Needs a teammate', { assigneeId: w.f.members.member.id });

      const forGuest = got(await w.list('guest', { teamId: w.f.teams.eng.id })).value;
      const forAdmin = got(await w.list('admin', { teamId: w.f.teams.eng.id })).value;

      const byName = (list: TemplateDto[], name: string) =>
        list.find((template) => template.name === name);
      expect(byName(forGuest, 'Needs the outsider')?.fields).toEqual({ priority: 1 });
      expect(byName(forGuest, 'Needs a teammate')?.fields).toEqual({
        assigneeId: w.f.members.member.id,
      });
      expect(byName(forAdmin, 'Needs the outsider')?.fields).toEqual({
        assigneeId: w.f.members.outsider.id,
        priority: 1,
      });
      expect(JSON.stringify(forGuest)).not.toContain(w.f.members.outsider.id);
    });

    it('answers a created template the same way as the list: the guest-only rule is for readers', async () => {
      const w = await world();

      const created = got(
        await w.create('admin', w.f.teams.eng.id, 'T', { assigneeId: w.f.members.outsider.id }),
      ).value;

      expect(created.fields.assigneeId).toBe(w.f.members.outsider.id);
    });
  });

  describe('the limit', () => {
    it('refuses the 51st template of a team with 409 template_limit, and only for that team', async () => {
      const w = await world();
      await w.db.orm.insert(issueTemplate).values(
        Array.from({ length: MAX_TEMPLATES_PER_TEAM }, (_, n) => ({
          workspaceId: w.f.workspaceId,
          teamId: w.f.teams.eng.id,
          name: `T ${n}`,
          fields: {},
        })),
      );

      expect(await w.create('owner', w.f.teams.eng.id, 'One too many')).toMatchObject({
        ok: false,
        status: 409,
        code: 'template_limit',
      });
      expect(got(await w.create('owner', w.solo.id, 'Another team')).ok).toBe(true);
    });

    it('lets a team that deleted one create again', async () => {
      const w = await world();
      const first = await w.made(w.f.teams.eng.id, 'First');
      await w.db.orm.insert(issueTemplate).values(
        Array.from({ length: MAX_TEMPLATES_PER_TEAM - 1 }, (_, n) => ({
          workspaceId: w.f.workspaceId,
          teamId: w.f.teams.eng.id,
          name: `T ${n}`,
          fields: {},
        })),
      );
      expect(await w.create('owner', w.f.teams.eng.id, 'Over')).toMatchObject({ status: 409 });

      got(await deleteTemplate(w.db.orm, await w.as('owner'), first.id));

      expect(got(await w.create('owner', w.f.teams.eng.id, 'Fits now')).ok).toBe(true);
    });

    it('holds at 50 when several creates race for the last two places', async () => {
      const w = await world();
      await w.db.orm.insert(issueTemplate).values(
        Array.from({ length: MAX_TEMPLATES_PER_TEAM - 2 }, (_, n) => ({
          workspaceId: w.f.workspaceId,
          teamId: w.f.teams.eng.id,
          name: `T ${n}`,
          fields: {},
        })),
      );

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, n) =>
          w.create(n % 2 === 0 ? 'owner' : 'admin', w.f.teams.eng.id, `Racer ${n}`),
        ),
      );

      expect(results.filter((result) => result.ok)).toHaveLength(2);
      expect(
        results.filter((result) => !result.ok && result.code === 'template_limit'),
      ).toHaveLength(8);
      const stored = await w.db.pool.query(
        'select count(*)::int as n from issue_template where team_id = $1',
        [w.f.teams.eng.id],
      );
      expect(stored.rows[0]?.n).toBe(MAX_TEMPLATES_PER_TEAM);
    });
  });

  describe('changing a template', () => {
    it('renames without touching the fields, and replaces the fields as a whole', async () => {
      const w = await world();
      const template = await w.made(w.f.teams.eng.id, 'Old', { priority: 2, title: 'Crash' });
      const owner = await w.as('owner');

      const renamed = got(
        await updateTemplate(w.db.orm, owner, template.id, { name: 'New' }),
      ).value;
      const replaced = got(
        await updateTemplate(w.db.orm, owner, template.id, { fields: { priority: 4 } }),
      ).value;

      expect(renamed).toMatchObject({ name: 'New', fields: { priority: 2, title: 'Crash' } });
      expect(replaced).toMatchObject({ name: 'New', fields: { priority: 4 } });
      expect(replaced.fields.title).toBeUndefined();
      expect(new Date(replaced.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(template.updatedAt).getTime(),
      );
      expect(replaced.createdAt).toBe(template.createdAt);
    });

    it('cannot move to another team: the body is strict', async () => {
      const w = await world();
      const template = await w.made(w.f.teams.eng.id, 'Stay');

      const result = await updateTemplate(w.db.orm, await w.as('owner'), template.id, {
        teamId: w.solo.id,
        name: 'Moved',
      });

      expect(result).toMatchObject({ ok: false, status: 400, code: 'invalid_input' });
      const [row] = await w.db.orm
        .select()
        .from(issueTemplate)
        .where(eq(issueTemplate.id, template.id));
      expect(row?.teamId).toBe(w.f.teams.eng.id);
      expect(row?.name).toBe('Stay');
    });

    it('is 400 for a body that is not a template', async () => {
      const w = await world();
      const owner = await w.as('owner');
      const template = await w.made(w.f.teams.eng.id, 'T');

      for (const body of [
        {},
        { name: '' },
        { fields: { colour: 'red' } },
        { fields: { dueInDays: 400 } },
      ]) {
        expect(await updateTemplate(w.db.orm, owner, template.id, body)).toMatchObject({
          ok: false,
          status: 400,
          code: 'invalid_input',
        });
      }
      expect(await createTemplate(w.db.orm, owner, { name: 'x' })).toMatchObject({
        ok: false,
        status: 400,
      });
    });

    it('deletes: the template is gone for everybody, and a second delete is 404', async () => {
      const w = await world();
      const template = await w.made(w.f.teams.eng.id, 'Bye');
      const owner = await w.as('owner');

      expect(got(await deleteTemplate(w.db.orm, owner, template.id)).value).toEqual({
        id: template.id,
      });

      expect(await w.names('member', { teamId: w.f.teams.eng.id })).toEqual([]);
      expect(await deleteTemplate(w.db.orm, owner, template.id)).toMatchObject({
        ok: false,
        status: 404,
      });
    });
  });

  describe('what is stored', () => {
    it('keeps the due date as a number of days and nothing else of the person who made it', async () => {
      const w = await world();

      const created = got(
        await w.create('owner', w.f.teams.eng.id, 'Weekly', {
          dueInDays: 7,
          description: '- [ ] a',
        }),
      ).value;

      const [row] = await w.db.orm
        .select()
        .from(issueTemplate)
        .where(eq(issueTemplate.id, created.id));
      expect(row?.fields).toEqual({ dueInDays: 7, description: '- [ ] a' });
      expect(row?.workspaceId).toBe(w.f.workspaceId);
      expect(row?.teamId).toBe(w.f.teams.eng.id);
    });
  });
});
