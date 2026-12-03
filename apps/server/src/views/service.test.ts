import { member, savedView, teamMember } from '@torch/shared/db/schema';
import {
  DEFAULT_DISPLAY,
  MAX_VIEWS_PER_MEMBER_PER_TEAM,
  type SavedViewDto,
} from '@torch/shared/views';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createView, deleteView, listViews, updateView } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[views/service.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

/** The success of a call, or a test failure that names the refusal. */
function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

/** The refusal of a call, or a test failure when it succeeded. */
function refused<T extends { ok: boolean }>(result: T): { status: number; code: string } {
  if (result.ok) throw new Error('expected a refusal, the call succeeded');
  return result as unknown as { status: number; code: string };
}

describe.skipIf(!databaseUrl)('saved view service', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const as = (who: Who) => actorOf(db, f, who);
    const input = (over: Record<string, unknown> = {}) => ({
      name: 'Urgent mine',
      teamId: f.teams.eng.id,
      filters: { priority: [1], assignee: ['me'] },
      display: DEFAULT_DISPLAY,
      shared: false,
      ...over,
    });
    const make = async (who: Who, over: Record<string, unknown> = {}): Promise<SavedViewDto> =>
      got(await createView(db.orm, await as(who), input(over))).value;
    return { db, f, as, input, make };
  }

  describe('create', () => {
    it('stores a personal view for its owner and answers the DTO', async () => {
      const { db, f, as, input } = await world();

      const made = got(await createView(db.orm, await as('member'), input())).value;

      expect(made).toMatchObject({
        teamId: f.teams.eng.id,
        ownerId: f.members.member.id,
        name: 'Urgent mine',
        shared: false,
        filters: { priority: [1], assignee: ['me'] },
        display: DEFAULT_DISPLAY,
      });
      expect(made.createdAt).toBe(made.updatedAt);
    });

    it('trims the name', async () => {
      const { make } = await world();

      expect((await make('member', { name: '  Spaced  ' })).name).toBe('Spaced');
    });

    it('lets a member and an admin share a view, but not a guest', async () => {
      const { db, as, input } = await world();

      expect(
        got(await createView(db.orm, await as('member'), input({ shared: true }))).value.shared,
      ).toBe(true);
      expect(
        got(await createView(db.orm, await as('admin'), input({ shared: true }))).value.shared,
      ).toBe(true);
      expect(
        refused(await createView(db.orm, await as('guest'), input({ shared: true }))),
      ).toMatchObject({
        status: 403,
        code: 'forbidden',
      });
    });

    it('lets a guest keep a personal view in a team they belong to', async () => {
      const { make } = await world();

      expect((await make('guest')).shared).toBe(false);
    });

    it('is 404 for a team the actor cannot see (private team, guest outside a team)', async () => {
      const { db, f, as, input } = await world();

      const hidden = input({ teamId: f.teams.ops.id });

      expect(refused(await createView(db.orm, await as('admin'), hidden))).toMatchObject({
        status: 404,
        code: 'not_found',
      });
      expect(refused(await createView(db.orm, await as('guest'), hidden))).toMatchObject({
        status: 404,
      });
    });

    it('is 404 for a team of another workspace or an unknown team', async () => {
      const { db, as, input } = await world();
      const other = await createWorkspaceFixture(db.orm);

      expect(
        refused(await createView(db.orm, await as('owner'), input({ teamId: other.teams.eng.id })))
          .status,
      ).toBe(404);
      expect(
        refused(await createView(db.orm, await as('owner'), input({ teamId: crypto.randomUUID() })))
          .status,
      ).toBe(404);
    });

    it('filters with an unknown key are 400', async () => {
      const { db, as, input } = await world();

      const result = await createView(
        db.orm,
        await as('member'),
        input({ filters: { colour: 'red' } }),
      );

      expect(refused(result)).toMatchObject({ status: 400, code: 'invalid_input' });
    });

    it('an empty name, a long name and a view with an owner field are 400', async () => {
      const { db, as, input } = await world();
      const member = await as('member');

      expect(refused(await createView(db.orm, member, input({ name: '  ' }))).status).toBe(400);
      expect(
        refused(await createView(db.orm, member, input({ name: 'x'.repeat(81) }))).status,
      ).toBe(400);
      expect(
        refused(await createView(db.orm, member, input({ ownerId: crypto.randomUUID() }))).status,
      ).toBe(400);
    });
  });

  describe('the limit of views per person and team', () => {
    /** `count` views that `who` owns in `teamId`, put straight into the table (a loop of creates would take long). */
    async function fill(
      { db, f }: Awaited<ReturnType<typeof world>>,
      who: Who,
      teamId: string,
      count: number,
      sharedEvery = 0,
    ) {
      await db.orm.insert(savedView).values(
        Array.from({ length: count }, (_, index) => ({
          workspaceId: f.workspaceId,
          teamId,
          ownerId: f.members[who].id,
          name: `Filled ${who} ${index}`,
          filters: {},
          display: DEFAULT_DISPLAY,
          shared: sharedEvery > 0 && who !== 'guest' && index % sharedEvery === 0,
        })),
      );
    }

    it('the limit is 100', () => {
      expect(MAX_VIEWS_PER_MEMBER_PER_TEAM).toBe(100);
    });

    it('refuses the 101st view of a person in a team with 409 view_limit, personal and shared counted together', async () => {
      const w = await world();
      await fill(w, 'member', w.f.teams.eng.id, MAX_VIEWS_PER_MEMBER_PER_TEAM - 1, 3);

      expect(got(await createView(w.db.orm, await w.as('member'), w.input())).value.name).toBe(
        'Urgent mine',
      );
      const over = await createView(w.db.orm, await w.as('member'), w.input({ shared: true }));

      expect(refused(over)).toMatchObject({ status: 409, code: 'view_limit' });
      const rows = await w.db.orm
        .select()
        .from(savedView)
        .where(and(eq(savedView.ownerId, w.f.members.member.id)));
      expect(rows).toHaveLength(MAX_VIEWS_PER_MEMBER_PER_TEAM);
    });

    it('counts only that person and that team', async () => {
      const w = await world();
      await fill(w, 'member', w.f.teams.eng.id, MAX_VIEWS_PER_MEMBER_PER_TEAM);

      expect(refused(await createView(w.db.orm, await w.as('member'), w.input())).code).toBe(
        'view_limit',
      );
      // Another person in the same team, and the same person in another team, still create.
      expect(got(await createView(w.db.orm, await w.as('admin'), w.input())).value.shared).toBe(
        false,
      );
      expect(
        got(
          await createView(
            w.db.orm,
            await w.as('member'),
            w.input({ teamId: w.f.teams.ops.id, name: 'In ops' }),
          ),
        ).value.name,
      ).toBe('In ops');
    });

    it('deleting a view frees a slot', async () => {
      const w = await world();
      await fill(w, 'member', w.f.teams.eng.id, MAX_VIEWS_PER_MEMBER_PER_TEAM - 1);
      const last = await w.make('member');
      expect(refused(await createView(w.db.orm, await w.as('member'), w.input())).code).toBe(
        'view_limit',
      );

      got(await deleteView(w.db.orm, await w.as('member'), last.id));

      expect(got(await createView(w.db.orm, await w.as('member'), w.input())).value.name).toBe(
        'Urgent mine',
      );
    });

    it('two creates at the same time with one slot left make one view', async () => {
      const w = await world();
      await fill(w, 'member', w.f.teams.eng.id, MAX_VIEWS_PER_MEMBER_PER_TEAM - 1);

      const [one, two] = await Promise.all([
        createView(w.db.orm, await w.as('member'), w.input({ name: 'One' })),
        createView(w.db.orm, await w.as('member'), w.input({ name: 'Two' })),
      ]);

      expect([one.ok, two.ok].sort()).toEqual([false, true]);
      const rows = await w.db.orm
        .select()
        .from(savedView)
        .where(eq(savedView.ownerId, w.f.members.member.id));
      expect(rows).toHaveLength(MAX_VIEWS_PER_MEMBER_PER_TEAM);
    });
  });

  describe('list', () => {
    it('a personal view is never listed to another member, an owner included', async () => {
      const { db, f, as, make } = await world();
      await make('member', { name: 'Private to the member' });

      for (const who of ['owner', 'admin', 'guest'] as const) {
        const listed = got(
          await listViews(db.orm, await as(who), { teamId: f.teams.eng.id }),
        ).value;
        expect(
          listed.map((view) => view.name),
          who,
        ).toEqual([]);
      }
      const own = got(
        await listViews(db.orm, await as('member'), { teamId: f.teams.eng.id }),
      ).value;
      expect(own.map((view) => view.name)).toEqual(['Private to the member']);
    });

    it('a shared view is listed to everybody who sees the team, a guest of the team too', async () => {
      const { db, f, as, make } = await world();
      await make('admin', { name: 'Everybody', shared: true });

      for (const who of ['owner', 'admin', 'member', 'guest'] as const) {
        const listed = got(
          await listViews(db.orm, await as(who), { teamId: f.teams.eng.id }),
        ).value;
        expect(
          listed.map((view) => view.name),
          who,
        ).toEqual(['Everybody']);
      }
    });

    it('lists the personal views of the actor first, then the shared ones, by name', async () => {
      const { db, f, as, make } = await world();
      await make('admin', { name: 'B shared', shared: true });
      await make('member', { name: 'Z mine' });
      await make('member', { name: 'A mine' });
      await make('owner', { name: 'A shared', shared: true });

      const listed = got(
        await listViews(db.orm, await as('member'), { teamId: f.teams.eng.id }),
      ).value;

      expect(listed.map((view) => view.name)).toEqual(['A mine', 'Z mine', 'A shared', 'B shared']);
    });

    it('without a team id lists the visible teams only; a team the actor cannot see is 404', async () => {
      const { db, f, as, make } = await world();
      await make('owner', { name: 'In ENG', shared: true });
      await make('owner', { name: 'In OPS', shared: true, teamId: f.teams.ops.id });

      const member = got(await listViews(db.orm, await as('member'), {}))
        .value.map((view) => view.name)
        .sort();
      const admin = got(await listViews(db.orm, await as('admin'), {})).value.map(
        (view) => view.name,
      );

      expect(member).toEqual(['In ENG', 'In OPS']);
      expect(admin).toEqual(['In ENG']);
      expect(
        refused(await listViews(db.orm, await as('admin'), { teamId: f.teams.ops.id })).status,
      ).toBe(404);
    });

    it('a shared view of a private team disappears for a member removed from it', async () => {
      const { db, f, as, make } = await world();
      await make('owner', { name: 'Ops view', shared: true, teamId: f.teams.ops.id });
      const before = got(
        await listViews(db.orm, await as('member'), { teamId: f.teams.ops.id }),
      ).value;
      expect(before.map((view) => view.name)).toEqual(['Ops view']);

      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, f.teams.ops.id), eq(teamMember.memberId, f.members.member.id)),
        );

      const after = await listViews(db.orm, await as('member'), { teamId: f.teams.ops.id });
      expect(refused(after).status).toBe(404);
      expect(got(await listViews(db.orm, await as('member'), {})).value).toEqual([]);
    });

    it('a malformed team id is 404', async () => {
      const { db, as } = await world();

      expect(refused(await listViews(db.orm, await as('member'), { teamId: 'nope' })).status).toBe(
        404,
      );
    });
  });

  describe('update', () => {
    it('the owner renames and changes the filters of their own view; updated_at moves', async () => {
      const { db, as, make } = await world();
      const view = await make('member');

      const changed = got(
        await updateView(db.orm, await as('member'), view.id, {
          name: 'Renamed',
          filters: { text: 'login' },
        }),
      ).value;

      expect(changed).toMatchObject({
        id: view.id,
        name: 'Renamed',
        filters: { text: 'login' },
        shared: false,
      });
      expect(new Date(changed.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(view.updatedAt).getTime(),
      );
    });

    it('a change that is only part of the fields keeps the rest', async () => {
      const { db, as, make } = await world();
      const view = await make('member');

      const changed = got(
        await updateView(db.orm, await as('member'), view.id, { name: 'Only the name' }),
      ).value;

      expect(changed.filters).toEqual(view.filters);
      expect(changed.display).toEqual(view.display);
    });

    it('an admin edits and a member cannot edit the shared view of another person', async () => {
      const { db, as, make } = await world();
      const view = await make('member', { shared: true });
      const byOwner = await make('owner', { shared: true });

      expect(
        got(await updateView(db.orm, await as('admin'), view.id, { name: 'Admin edit' })).value
          .name,
      ).toBe('Admin edit');
      expect(
        refused(await updateView(db.orm, await as('member'), byOwner.id, { name: 'No' })),
      ).toMatchObject({
        status: 403,
        code: 'forbidden',
      });
      expect(
        refused(await updateView(db.orm, await as('guest'), view.id, { name: 'No' })).status,
      ).toBe(403);
    });

    it('only the owner of a view changes whether it is shared', async () => {
      const { db, as, make } = await world();
      const view = await make('member', { shared: true });

      const byAdmin = await updateView(db.orm, await as('admin'), view.id, { shared: false });
      const byOwner = got(
        await updateView(db.orm, await as('member'), view.id, { shared: false }),
      ).value;

      expect(refused(byAdmin).status).toBe(403);
      expect(byOwner.shared).toBe(false);
    });

    describe('a member who owns a shared view and is made a guest afterwards', () => {
      async function demoted() {
        const w = await world();
        const view = await w.make('member', { shared: true });
        const asMember = await w.as('member');
        await w.db.orm
          .update(member)
          .set({ role: 'guest' })
          .where(eq(member.id, w.f.members.member.id));
        return { ...w, view, asMember };
      }

      it('cannot edit it while it is shared', async () => {
        const { db, view, asMember } = await demoted();

        for (const change of [
          { name: 'Renamed' },
          { filters: { priority: [2] } },
          { display: DEFAULT_DISPLAY },
        ]) {
          expect(refused(await updateView(db.orm, asMember, view.id, change))).toMatchObject({
            status: 403,
            code: 'forbidden',
          });
        }
      });

      it('can make it personal, and edit it from then on', async () => {
        const { db, view, asMember } = await demoted();

        const personal = got(
          await updateView(db.orm, asMember, view.id, { shared: false, name: 'Mine now' }),
        ).value;
        const renamed = got(await updateView(db.orm, asMember, view.id, { name: 'Again' })).value;

        expect(personal).toMatchObject({ shared: false, name: 'Mine now' });
        expect(renamed.name).toBe('Again');
      });

      it('cannot hand it back to the team once it is personal', async () => {
        const { db, view, asMember } = await demoted();
        got(await updateView(db.orm, asMember, view.id, { shared: false }));

        expect(refused(await updateView(db.orm, asMember, view.id, { shared: true })).status).toBe(
          403,
        );
      });

      it('can delete it', async () => {
        const { db, view, asMember } = await demoted();

        expect(got(await deleteView(db.orm, asMember, view.id)).value).toEqual({ id: view.id });
      });
    });

    it('the personal view of another person is 404 for everybody, an owner included', async () => {
      const { db, as, make } = await world();
      const view = await make('member');

      for (const who of ['owner', 'admin', 'guest'] as const) {
        const result = await updateView(db.orm, await as(who), view.id, { name: 'Mine now' });
        expect(refused(result).status, who).toBe(404);
      }
    });

    it('a guest cannot share a view of their own', async () => {
      const { db, as, make } = await world();
      const view = await make('guest');

      const result = await updateView(db.orm, await as('guest'), view.id, { shared: true });

      expect(refused(result)).toMatchObject({ status: 403, code: 'forbidden' });
    });

    it('a view whose team the actor no longer sees is 404', async () => {
      const { db, f, as, make } = await world();
      const view = await make('member', { teamId: f.teams.ops.id });
      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, f.teams.ops.id), eq(teamMember.memberId, f.members.member.id)),
        );

      const result = await updateView(db.orm, await as('member'), view.id, { name: 'Gone' });

      expect(refused(result).status).toBe(404);
    });

    it('an unknown filter key, an empty change and a team field are 400', async () => {
      const { db, f, as, make } = await world();
      const view = await make('member');
      const member = await as('member');

      expect(
        refused(await updateView(db.orm, member, view.id, { filters: { colour: 'red' } })).status,
      ).toBe(400);
      expect(refused(await updateView(db.orm, member, view.id, {})).status).toBe(400);
      expect(
        refused(await updateView(db.orm, member, view.id, { teamId: f.teams.ops.id })).status,
      ).toBe(400);
    });

    it('an unknown id, a malformed id and an id of another workspace are 404', async () => {
      const { db, as, make } = await world();
      const other = await createWorkspaceFixture(db.orm);
      const view = await make('member');
      const outsider = await actorOf(db, other, 'owner');

      expect(
        refused(await updateView(db.orm, await as('member'), crypto.randomUUID(), { name: 'x' }))
          .status,
      ).toBe(404);
      expect(
        refused(await updateView(db.orm, await as('member'), 'nope', { name: 'x' })).status,
      ).toBe(404);
      expect(refused(await updateView(db.orm, outsider, view.id, { name: 'x' })).status).toBe(404);
    });
  });

  describe('delete', () => {
    it('the owner deletes their own view', async () => {
      const { db, f, as, make } = await world();
      const view = await make('member');

      const result = got(await deleteView(db.orm, await as('member'), view.id)).value;

      expect(result).toEqual({ id: view.id });
      expect(
        await db.orm.select().from(savedView).where(eq(savedView.workspaceId, f.workspaceId)),
      ).toEqual([]);
    });

    it('an admin deletes the shared view of a member, a member cannot delete the shared view of an admin', async () => {
      const { db, as, make } = await world();
      const byMember = await make('member', { shared: true });
      const byAdmin = await make('admin', { shared: true });

      expect(refused(await deleteView(db.orm, await as('member'), byAdmin.id)).status).toBe(403);
      expect(refused(await deleteView(db.orm, await as('guest'), byMember.id)).status).toBe(403);
      expect(got(await deleteView(db.orm, await as('admin'), byMember.id)).value).toEqual({
        id: byMember.id,
      });
    });

    it('the personal view of another person is 404, and nothing is deleted', async () => {
      const { db, f, as, make } = await world();
      const view = await make('member');

      expect(refused(await deleteView(db.orm, await as('owner'), view.id)).status).toBe(404);

      const rows = await db.orm
        .select()
        .from(savedView)
        .where(eq(savedView.workspaceId, f.workspaceId));
      expect(rows.map((row) => row.id)).toEqual([view.id]);
    });

    it('deleting twice is 404 the second time; another workspace and a malformed id are 404', async () => {
      const { db, as, make } = await world();
      const other = await createWorkspaceFixture(db.orm);
      const view = await make('member');

      got(await deleteView(db.orm, await as('member'), view.id));

      expect(refused(await deleteView(db.orm, await as('member'), view.id)).status).toBe(404);
      expect(
        refused(await deleteView(db.orm, await actorOf(db, other, 'owner'), view.id)).status,
      ).toBe(404);
      expect(refused(await deleteView(db.orm, await as('member'), 'nope')).status).toBe(404);
    });
  });
});
