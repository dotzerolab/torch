import {
  cycle,
  cycleDay,
  document,
  externalRef,
  issueTemplate,
  label,
  member,
  project,
  projectMember,
  projectMilestone,
  projectTeam,
  projectUpdate,
  team,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { issueMagicLink } from '../../auth/magic-link.ts';
import { acceptInvite, createInvite } from '../../invites/service.ts';
import { loadVisibleTeamIds } from '../../permissions/load-actor.ts';
import { readProjectsByIds } from '../../projects/visible.ts';
import { listPrivateTeamDirectory } from '../../teams/service.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { importWorld, writeFingerprint } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { createWritePhase } from './phase.ts';

const databaseUrl = process.env.DATABASE_URL;
const ROLES: Who[] = ['owner', 'admin', 'member', 'guest', 'outsider'];

describe.skipIf(!databaseUrl)('writing people, teams and projects (Postgres)', () => {
  const database = useSharedDatabase();

  /** The write step as far as the containers go: the issues have a task of their own. */
  const containers = createWritePhase({
    only: [
      'people',
      'team',
      'state',
      'label-groups',
      'label',
      'cycle',
      'project',
      'milestone',
      'project_update',
      'document',
      'template',
    ],
  });

  async function written() {
    const world = await importWorld(database());
    await world.run(containers);
    return world;
  }

  it('containers of the small world, field by field', async () => {
    const world = await written();
    const { orm } = world.db;
    const w = world.workspaceId;

    // People: seven who are new and a "Linear" author; nobody who was here is changed.
    const made = await orm
      .select()
      .from(member)
      .where(and(eq(member.workspaceId, w), inArray(member.id, await newMemberIds(world))));
    expect(made).toHaveLength(8);
    expect(made.every((m) => m.deactivatedAt !== null && m.activatedAt === null)).toBe(true);
    const byName = new Map(made.map((m) => [m.name, m]));
    expect(byName.get('Dev Rao')).toMatchObject({ role: 'guest', kind: 'person' });
    expect(byName.get('Ben Lindqvist')).toMatchObject({
      role: 'member',
      email: 'ben.lindqvist@example.test',
    });
    expect(byName.get('Sync Bridge')).toMatchObject({ role: 'guest', kind: 'service' });
    expect(byName.get('Sync Bridge')?.email.endsWith('@service.invalid')).toBe(true);
    expect(byName.get('Linear')).toMatchObject({ kind: 'service', role: 'guest' });
    expect(byName.has('Mara Quintero')).toBe(false);

    // Teams: the four that can come, held and private for now, with the settings the source had.
    const teams = await orm
      .select()
      .from(team)
      .where(and(eq(team.workspaceId, w), eq(team.movingFrom, 'linear')));
    expect(teams.map((t) => t.key).sort()).toEqual(['ENG', 'LAB', 'OLD', 'OPS']);
    const eng = teams.find((t) => t.key === 'ENG');
    expect(eng).toMatchObject({
      id: world.id('team', 'team-eng'),
      name: 'Engineering',
      private: true,
      timezone: 'Europe/Berlin',
      cyclesEnabled: true,
      cycleWeeks: 2,
      triageEnabled: true,
      estimateScale: 'fibonacci',
      issueCounter: 0,
    });
    expect(teams.find((t) => t.key === 'OPS')).toMatchObject({
      name: 'Operations',
      estimateScale: 'fibonacci',
    });
    expect(teams.find((t) => t.key === 'LAB')).toMatchObject({ estimateScale: 'linear' });
    expect(teams.every((t) => t.private)).toBe(true);
    expect(
      await orm
        .select()
        .from(teamMember)
        .where(
          inArray(
            teamMember.teamId,
            teams.map((t) => t.id),
          ),
        ),
    ).toEqual([]);

    // States: renumbered from 0 by type, the second "Done" renamed, "Duplicate" is a canceled state.
    const engStates = await orm
      .select()
      .from(workflowState)
      .where(eq(workflowState.teamId, world.id('team', 'team-eng')));
    expect(engStates.sort((a, b) => a.position - b.position).map((s) => [s.name, s.type])).toEqual([
      ['Triage', 'triage'],
      ['Backlog', 'backlog'],
      ['Todo', 'unstarted'],
      ['In Progress', 'started'],
      ['In Review', 'started'],
      ['Done', 'completed'],
      ['Done (2)', 'completed'],
      ['Canceled', 'canceled'],
      ['Duplicate', 'canceled'],
    ]);
    expect(await count(orm, workflowState, w)).toBe(22 - 3 + (await baseline(world, 'states')));

    // Labels: groups first, and the children point at their group.
    const area = world.id('label', 'lbl-area');
    const web = await orm
      .select()
      .from(label)
      .where(eq(label.id, world.id('label', 'lbl-area-web')));
    expect(web[0]).toMatchObject({
      parentId: area,
      name: 'Web',
      teamId: world.id('team', 'team-eng'),
    });
    const group = await orm.select().from(label).where(eq(label.id, area));
    expect(group[0]).toMatchObject({ isGroup: true, name: 'Area' });
    expect((await orm.select().from(label).where(eq(label.workspaceId, w))).length).toBe(
      11 + (await baseline(world, 'labels')),
    );

    // Cycles with their days, projects with teams and members, milestones, updates, documents, templates.
    expect((await orm.select().from(cycle).where(eq(cycle.workspaceId, w))).length).toBe(7);
    expect(
      (await orm.select().from(cycleDay).where(eq(cycleDay.workspaceId, w))).length,
    ).toBeGreaterThan(0);
    expect((await orm.select().from(project).where(eq(project.workspaceId, w))).length).toBe(4);
    const bridge = world.id('project', 'prj-bridge');
    expect(
      (await orm.select().from(projectTeam).where(eq(projectTeam.projectId, bridge)))
        .map((r) => r.teamId)
        .sort(),
    ).toEqual([world.id('team', 'team-eng'), world.id('team', 'team-ops')].sort());
    expect(
      (await orm.select().from(projectMember).where(eq(projectMember.workspaceId, w))).length,
    ).toBeGreaterThan(0);
    expect(
      (await orm.select().from(projectMilestone).where(eq(projectMilestone.workspaceId, w))).length,
    ).toBe(5);
    expect(
      (await orm.select().from(projectUpdate).where(eq(projectUpdate.workspaceId, w))).length,
    ).toBe(4);
    expect((await orm.select().from(document).where(eq(document.workspaceId, w))).length).toBe(5);
    expect(
      (await orm.select().from(issueTemplate).where(eq(issueTemplate.workspaceId, w))).length,
    ).toBe(2);

    // A reference with its base for every one of them; the held teams carry the mark and nothing about visibility.
    const refs = await orm.select().from(externalRef).where(eq(externalRef.workspaceId, w));
    const of = (type: string) => refs.filter((r) => r.subjectType === type);
    expect(of('team')).toHaveLength(4);
    expect(of('state')).toHaveLength(19);
    expect(of('project')).toHaveLength(4);
    expect(of('member').length).toBeGreaterThanOrEqual(8); // seven new, Mara, the application
    expect(refs.every((r) => r.base !== null)).toBe(true);
    const engRef = of('team').find((r) => r.subjectId === world.id('team', 'team-eng'));
    expect(engRef?.base).toMatchObject({ unpublished: '1' });
    expect(engRef?.base).not.toHaveProperty('private');
    expect(engRef?.base).not.toHaveProperty('members');
    expect(of('project').find((r) => r.subjectId === bridge)?.base).toMatchObject({
      teams: [world.id('team', 'team-eng'), world.id('team', 'team-ops')].sort(),
    });
  }, 120_000);

  it('a second run on the same world changes nothing', async () => {
    const world = await written();
    const before = await writeFingerprint(world.db.orm);
    await world.run(containers, {}, await world.again());
    expect(await writeFingerprint(world.db.orm)).toEqual(before);
  }, 120_000);

  it('while writing, nobody but an admin directory shows the new teams or their projects', async () => {
    const world = await written();
    const { db } = world;
    const teamIds = [
      ...['team-eng', 'team-ops', 'team-lab', 'team-old'].map((t) => world.id('team', t)),
    ];
    for (const who of ROLES) {
      const actor = await actorOf(db, world.staged.run.fixture, who);
      const visible = await loadVisibleTeamIds(db.orm, actor);
      expect(
        visible.filter((id) => teamIds.includes(id)),
        who,
      ).toEqual([]);
      const projects = await readProjectsByIds(db.orm, actor, [
        world.id('project', 'prj-atlas'),
        world.id('project', 'prj-bridge'),
        world.id('project', 'prj-lantern'),
      ]);
      expect(projects, who).toEqual([]);
    }
    // The management directory of private teams lists them, with a count of zero people, for an owner and an admin.
    for (const who of ['owner', 'admin'] as const) {
      const actor = await actorOf(db, world.staged.run.fixture, who);
      const listed = await listPrivateTeamDirectory(db.orm, actor);
      expect(listed.ok).toBe(true);
      if (!listed.ok) continue;
      const ours = listed.value.filter((t) => teamIds.includes(t.id));
      expect(ours.map((t) => t.key).sort()).toEqual(['ENG', 'LAB', 'OLD', 'OPS']);
      expect(ours.every((t) => t.memberCount === 0 && !t.isMember)).toBe(true);
    }
  }, 120_000);

  it('a placeholder cannot get a sign-in link', async () => {
    const world = await written();
    const link = await issueMagicLink(world.db.orm, {
      email: 'ben.lindqvist@example.test',
      now: new Date(),
    });
    expect(link).toBeNull();
  }, 120_000);

  it('invited at the same address they come back as the same member, with the invited teams only', async () => {
    const world = await written();
    const { db } = world;
    const fixture = world.staged.run.fixture;
    const ben = world.id('user', 'usr-ben');
    expect(
      (await db.orm.select().from(member).where(eq(member.id, ben)))[0]?.deactivatedAt,
    ).not.toBeNull();
    // Give the placeholder a seat in a team, as publishing will: an invite replaces every seat with the invited ones.
    await db.orm
      .insert(teamMember)
      .values({
        workspaceId: world.workspaceId,
        teamId: world.id('team', 'team-eng'),
        memberId: ben,
      });
    const admin = await actorOf(db, fixture, 'admin');
    const made = await createInvite(
      db.orm,
      admin,
      { email: 'ben.lindqvist@example.test', role: 'member', teamIds: [fixture.teams.eng.id] },
      { now: new Date() },
    );
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const accepted = await acceptInvite(db.orm, {
      token: made.value.token,
      name: 'Ben Lindqvist',
      now: new Date(),
      userAgent: null,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.memberId).toBe(ben);
    const seats = await db.orm.select().from(teamMember).where(eq(teamMember.memberId, ben));
    expect(seats.map((s) => s.teamId)).toEqual([fixture.teams.eng.id]);
    expect(
      (await db.orm.select().from(member).where(eq(member.id, ben)))[0]?.deactivatedAt,
    ).toBeNull();
  }, 120_000);

  it('an invite to another address makes another person and leaves the history alone', async () => {
    const world = await written();
    const { db } = world;
    const fixture = world.staged.run.fixture;
    const admin = await actorOf(db, fixture, 'admin');
    const before = await db.orm
      .select()
      .from(member)
      .where(eq(member.id, world.id('user', 'usr-ben')));
    const made = await createInvite(
      db.orm,
      admin,
      { email: 'another.address@example.test', role: 'member', teamIds: [] },
      { now: new Date() },
    );
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const accepted = await acceptInvite(db.orm, {
      token: made.value.token,
      name: 'Ben Lindqvist',
      now: new Date(),
      userAgent: null,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.memberId).not.toBe(world.id('user', 'usr-ben'));
    const after = await db.orm
      .select()
      .from(member)
      .where(eq(member.id, world.id('user', 'usr-ben')));
    expect(after).toEqual(before);
  }, 120_000);

  it('a pending invite accepted after the import lands on the imported row', async () => {
    const world = await importWorld(database());
    const { db } = world;
    const fixture = world.staged.run.fixture;
    const admin = await actorOf(db, fixture, 'admin');
    // Invited first: the address has no member yet.
    const made = await createInvite(
      db.orm,
      admin,
      { email: 'farah.haddad@example.test', role: 'member', teamIds: [] },
      { now: new Date() },
    );
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    await world.run(containers);
    const accepted = await acceptInvite(db.orm, {
      token: made.value.token,
      name: 'Farah Haddad',
      now: new Date(),
      userAgent: null,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.memberId).toBe(world.id('user', 'usr-farah'));
  }, 120_000);

  it('a person who takes the address of a new person between the plan and the write stops the write before anything is written', async () => {
    const world = await importWorld(database());
    const { db } = world;
    const { addMember } = await import('../../test/fixtures.ts');
    const racing = createWritePhase({
      only: ['people', 'team'],
      // The context is built by now: the address the import counted on is taken after that.
      afterContext: async () => {
        await addMember(db.orm, world.workspaceId, 'member', {
          email: 'ben.lindqvist@example.test',
        });
      },
    });
    await expect(world.run(racing)).rejects.toMatchObject({ code: 'people_changed' });
    expect(
      (
        await db.orm
          .select()
          .from(team)
          .where(and(eq(team.workspaceId, world.workspaceId), eq(team.movingFrom, 'linear')))
      ).length,
    ).toBe(0);
    expect(
      (
        await db.orm
          .select()
          .from(member)
          .where(eq(member.id, world.id('user', 'usr-ada')))
      ).length,
    ).toBe(0);
  }, 120_000);
});

async function count(orm: import('../../db.ts').Orm, table: typeof workflowState, w: string) {
  return (await orm.select().from(table).where(eq(table.workspaceId, w))).length;
}

/** The rows of the fixture workspace that existed before the import (the states of its own two teams, no labels). */
async function baseline(world: Awaited<ReturnType<typeof importWorld>>, what: 'states' | 'labels') {
  void world;
  return what === 'states' ? 12 : 0;
}

async function newMemberIds(world: Awaited<ReturnType<typeof importWorld>>): Promise<string[]> {
  const names = ['usr-ada', 'usr-ben', 'usr-dev', 'usr-eli', 'usr-farah', 'usr-unal'];
  return [
    ...names.map((n) => world.id('user', n)),
    world.id('service_member', 'usr-sync'),
    world.id('service_member', 'linear:author'),
  ];
}
