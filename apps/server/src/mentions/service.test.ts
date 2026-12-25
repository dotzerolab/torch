import { member, teamMember } from '@torch/shared/db/schema';
import { canSeeMember } from '@torch/shared/permissions';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { membersWhoCanSeeTeam } from '../issues/references.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { listMentionCandidates } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mentions/service.test] SKIPPED: DATABASE_URL is not set. ' +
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

describe.skipIf(!databaseUrl)('mention candidates service', () => {
  const getDb = useSharedDatabase();

  /**
   * The layout: ENG is public with the owner, admin, member and guest; OPS is private with the owner and the member; the
   * outsider is an active member of no team. Another workspace holds the same layout.
   */
  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const other = await createWorkspaceFixture(db.orm);
    const ask = async (who: Who, teamId: string) =>
      listMentionCandidates(db.orm, await actorOf(db, f, who), teamId);
    const handles = async (who: Who, teamId: string) =>
      got(await ask(who, teamId)).value.map((candidate) => candidate.handle);
    return { db, f, other, ask, handles };
  }

  describe('a public team', () => {
    it('lists every active member who is not a guest and the guests who belong to it', async () => {
      const { db, f, handles } = await world();
      // A guest who is in no team is not offered, a second guest who joins ENG is.
      await addMember(db.orm, f.workspaceId, 'guest');
      const joined = await addMember(db.orm, f.workspaceId, 'guest', {
        name: 'Zed Guest',
        teamIds: [f.teams.eng.id],
      });

      const found = await handles('owner', f.teams.eng.id);

      expect(found).toEqual(['admin', 'guest', 'member', 'outsider', 'owner', joined.handle]);
    });

    it('is the same list for an admin and for a member', async () => {
      const { f, handles } = await world();

      expect(await handles('admin', f.teams.eng.id)).toEqual(
        await handles('owner', f.teams.eng.id),
      );
      expect(await handles('member', f.teams.eng.id)).toEqual(
        await handles('owner', f.teams.eng.id),
      );
    });

    it('offers a member who belongs to no team, but not a guest who belongs to no team', async () => {
      const { db, f, handles } = await world();
      const strayGuest = await addMember(db.orm, f.workspaceId, 'guest');

      const found = await handles('member', f.teams.eng.id);

      expect(found).toContain('outsider');
      expect(found).not.toContain(strayGuest.handle);
    });

    it('sorts by name, case apart, and includes the person who asks', async () => {
      const { db, f } = await world();
      await addMember(db.orm, f.workspaceId, 'member', { name: 'zoe lowercase' });
      await addMember(db.orm, f.workspaceId, 'member', { name: 'Amélie First' });

      const names = got(
        await listMentionCandidates(db.orm, await actorOf(db, f, 'member'), f.teams.eng.id),
      ).value.map((candidate) => candidate.name);

      expect(names[0]).toBe('Admin Example');
      expect(names.at(-1)).toBe('zoe lowercase');
      expect(names).toContain('Member Example');
      expect(names).toContain('Amélie First');
    });
  });

  describe('a private team', () => {
    it('lists only the people who belong to it: an owner or admin outside it is absent', async () => {
      const { db, f, handles } = await world();
      const ownerOnlyAdmin = await addMember(db.orm, f.workspaceId, 'admin');

      const found = await handles('owner', f.teams.ops.id);

      expect(found).toEqual(['member', 'owner']);
      expect(found).not.toContain('admin');
      expect(found).not.toContain(ownerOnlyAdmin.handle);
    });

    it('answers 404 to an admin, a guest and an outsider who cannot see the team', async () => {
      const { ask, f } = await world();

      for (const who of ['admin', 'guest', 'outsider'] as const) {
        const result = await ask(who, f.teams.ops.id);
        expect(result).toMatchObject({ ok: false, status: 404, code: 'not_found' });
      }
    });

    it('drops a person who is removed from the team on the next request', async () => {
      const { db, f, handles } = await world();
      expect(await handles('owner', f.teams.ops.id)).toContain('member');

      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, f.teams.ops.id), eq(teamMember.memberId, f.members.member.id)),
        );

      expect(await handles('owner', f.teams.ops.id)).toEqual(['owner']);
    });

    it('answers 404 to the person who was removed', async () => {
      const { db, f, ask } = await world();
      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, f.teams.ops.id), eq(teamMember.memberId, f.members.member.id)),
        );

      expect(await ask('member', f.teams.ops.id)).toMatchObject({ ok: false, status: 404 });
    });
  });

  describe('who is left out', () => {
    it('a deactivated person', async () => {
      const { db, f, handles } = await world();
      await db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, f.members.admin.id));

      const found = await handles('owner', f.teams.eng.id);

      expect(found).not.toContain('admin');
      expect(found).toContain('member');
    });

    it('a person of another workspace, even with the same handle', async () => {
      const { db, f, other, handles } = await world();
      await addMember(db.orm, other.workspaceId, 'member', { name: 'Foreign Person' });

      const found = got(
        await listMentionCandidates(db.orm, await actorOf(db, f, 'owner'), f.teams.eng.id),
      ).value;

      expect(found.map((candidate) => candidate.name)).not.toContain('Foreign Person');
      expect(found.map((candidate) => candidate.id)).not.toContain(other.members.owner.id);
      expect(await handles('owner', f.teams.eng.id)).toHaveLength(5);
    });
  });

  describe('a guest who asks', () => {
    it('receives only the people who share a team with them and can see the team', async () => {
      const { f, handles } = await world();

      const found = await handles('guest', f.teams.eng.id);

      // The outsider sees ENG (it is public) but shares no team with the guest: not offered.
      expect(found).toEqual(['admin', 'guest', 'member', 'owner']);
      expect(found).not.toContain('outsider');
    });

    it('never receives somebody they cannot see through the member list rule', async () => {
      const { db, f } = await world();
      const extra = await freshTeam(db, f, 'GST');
      // A member who is in no team sees the public team GST, but shares nothing with the guest: not offered to them.
      const lonely = await addMember(db.orm, f.workspaceId, 'member');

      const found = got(
        await listMentionCandidates(db.orm, await actorOf(db, f, 'guest'), extra.team.id),
      ).value.map((candidate) => candidate.id);

      expect(found).not.toContain(lonely.id);
      expect(found).toContain(f.members.guest.id);
    });
  });

  describe('the answer', () => {
    it('holds exactly an id, a name and a handle for each person', async () => {
      const { ask, f } = await world();

      const { value } = got(await ask('owner', f.teams.eng.id));

      expect(value.length).toBeGreaterThan(0);
      for (const candidate of value) {
        expect(Object.keys(candidate).sort()).toEqual(['handle', 'id', 'name']);
      }
      expect(value).toContainEqual({
        id: f.members.member.id,
        name: 'Member Example',
        handle: 'member',
      });
    });

    it('is the people the issue rules call able to see the team and a guest may see', async () => {
      const { db, f } = await world();
      const everybody = await db.orm
        .select({ id: member.id })
        .from(member)
        .where(eq(member.workspaceId, f.workspaceId));
      const team = { id: f.teams.eng.id, workspaceId: f.workspaceId, private: false };
      const allowed = await db.orm.transaction((tx) =>
        membersWhoCanSeeTeam(
          tx,
          team,
          everybody.map((row) => row.id),
        ),
      );
      const asker = await actorOf(db, f, 'guest');
      const rows = await db.orm
        .select({ id: teamMember.memberId, teamId: teamMember.teamId })
        .from(teamMember)
        .where(eq(teamMember.workspaceId, f.workspaceId));
      const teamsOf = (id: string) =>
        new Set(rows.filter((row) => row.id === id).map((row) => row.teamId));

      const expected = [...allowed].filter((id) =>
        canSeeMember(asker, { id, workspaceId: f.workspaceId, teamIds: teamsOf(id) }),
      );
      const found = got(await listMentionCandidates(db.orm, asker, f.teams.eng.id)).value.map(
        (candidate) => candidate.id,
      );

      expect(found.sort()).toEqual(expected.sort());
    });
  });

  describe('the team', () => {
    it('is 404 for an id that is not a uuid, one that does not exist and a team of another workspace', async () => {
      const { ask, other } = await world();

      for (const teamId of [
        'not-a-uuid',
        '99999999-9999-4999-8999-999999999999',
        other.teams.eng.id,
      ]) {
        expect(await ask('owner', teamId)).toMatchObject({
          ok: false,
          status: 404,
          code: 'not_found',
        });
      }
    });

    it('is 401 for a person who was deactivated after the request began', async () => {
      const { db, f } = await world();
      const asker = await actorOf(db, f, 'member');
      await db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, f.members.member.id));

      const result = await listMentionCandidates(db.orm, asker, f.teams.eng.id);

      expect(result).toMatchObject({ ok: false, status: 401 });
    });
  });

  describe('a workspace that grew at once', () => {
    it('answers quickly with 9,000 people while the statistics still describe a small one', async () => {
      const db = getDb();
      // Statistics of many small workspaces, then a large one arrives and nothing has analyzed it yet: the planner
      // expects a handful of rows in it, and a join of people and memberships compared every pair (81 million here).
      await db.orm.execute(sql`
        with w as (
          insert into workspace (name, slug)
          select 'Small ' || g, 'small-' || g || '-' || gen_random_uuid() from generate_series(1, 200) g returning id
        ), t as (
          insert into team (workspace_id, name, key) select id, 'Eng', 'ENG' from w returning id, workspace_id
        ), m as (
          insert into member (workspace_id, email, name, handle, role)
          select w.id, 'p' || g || '@small.test', 'P' || g, 'p' || g, 'member' from w, generate_series(1, 5) g
          returning id, workspace_id
        )
        insert into team_member (workspace_id, team_id, member_id)
        select t.workspace_id, t.id, m.id from t join m using (workspace_id)`);
      await db.orm.execute(sql`analyze member, team_member`);
      const f = await createWorkspaceFixture(db.orm);
      const { workspaceId } = f;
      const teamId = f.teams.eng.id;
      await db.orm.execute(sql`
        with m as (
          insert into member (workspace_id, email, name, handle, role)
          select ${workspaceId}::uuid, 'n' || g || '@big.test', 'N' || g, 'n' || g, 'member'
          from generate_series(1, 9000) g returning id
        )
        insert into team_member (workspace_id, team_id, member_id)
        select ${workspaceId}::uuid, ${teamId}::uuid, id from m`);

      const asker = await actorOf(db, f, 'owner');
      const start = performance.now();
      const found = got(await listMentionCandidates(db.orm, asker, teamId)).value;
      const took = performance.now() - start;

      expect(found.length).toBe(9005);
      // Two plain reads take some tens of milliseconds; the join took more than a second.
      expect(took, `${Math.round(took)} ms`).toBeLessThan(800);
    }, 30_000);
  });
});
