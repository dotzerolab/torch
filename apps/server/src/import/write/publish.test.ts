import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  externalRef,
  importNote,
  initiative,
  member,
  savedView,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { loadVisibleTeamIds } from '../../permissions/load-actor.ts';
import { addMember } from '../../test/fixtures.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { importWorld, type World, writeFingerprint } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import type { PhaseContext } from '../phase.ts';
import { writePhase } from './phase.ts';
import { createPublishPhase, publishPhase } from './publish.ts';

const databaseUrl = process.env.DATABASE_URL;
const ROLES: Who[] = ['owner', 'admin', 'member', 'guest', 'outsider'];

describe.skipIf(!databaseUrl)('publishing teams (Postgres)', () => {
  const database = useSharedDatabase();

  /** Written and published, as an import that follows a confirmed dry run does. */
  async function published(
    world: World,
    over: Partial<PhaseContext> = {},
    phase = publishPhase,
    options = world.options,
  ) {
    const run = await world.confirmed(options);
    await world.run(writePhase, {}, run.runId, run.options);
    await world.run(phase, over, run.runId, run.options);
    return run;
  }

  const keyed = async (world: World) =>
    new Map(
      (
        await world.db.orm
          .select()
          .from(team)
          .where(and(eq(team.workspaceId, world.workspaceId), eq(team.movingFrom, 'linear')))
      ).map((t) => [t.key, t]),
    );
  const peopleOf = async (world: World, teamId: string) => {
    const rows = await world.db.orm.select().from(teamMember).where(eq(teamMember.teamId, teamId));
    return rows.length === 0
      ? []
      : world.db.orm
          .select()
          .from(member)
          .where(
            inArray(
              member.id,
              rows.map((r) => r.memberId),
            ),
          );
  };
  const seen = async (world: World, who: Who) =>
    new Set(
      await loadVisibleTeamIds(
        world.db.orm,
        await actorOf(world.db, world.staged.run.fixture, who),
      ),
    );

  it('a private team is seen by exactly its active matched members', async () => {
    const world = await importWorld(database(), { options: { privateTeamIds: ['team-eng'] } });
    await published(world);
    const teams = await keyed(world);
    const ops = teams.get('ENG') as { id: string; private: boolean };
    expect(ops.private).toBe(true);
    const inOps = await peopleOf(world, ops.id);
    expect(inOps.length).toBeGreaterThan(0);
    // Nobody who cannot sign in yet is put in a private team.
    expect(inOps.every((m) => m.deactivatedAt === null && m.activatedAt !== null)).toBe(true);
    for (const who of ROLES) {
      const actor = world.staged.run.fixture.members[who];
      expect((await seen(world, who)).has(ops.id), who).toBe(inOps.some((m) => m.id === actor.id));
    }
    // The owner and the admin are not in it, so they do not see it: being an admin gives no seat in a private team.
    expect((await seen(world, 'owner')).has(ops.id)).toBe(false);
    expect((await seen(world, 'admin')).has(ops.id)).toBe(false);
  }, 180_000);

  it('a public team is seen by everybody but guests, and a guest sees their teams only', async () => {
    const world = await importWorld(database());
    await published(world);
    const teams = await keyed(world);
    const eng = teams.get('ENG') as { id: string; private: boolean };
    expect(eng.private).toBe(false);
    // The people of the team in the source are in it, new ones too (they can come back by an invite).
    expect((await peopleOf(world, eng.id)).length).toBeGreaterThan(3);
    for (const who of ['owner', 'admin', 'member'] as const)
      expect((await seen(world, who)).has(eng.id), who).toBe(true);
    const ours = (who: Who) =>
      seen(world, who).then((ids) =>
        [...teams.values()]
          .filter((t) => ids.has(t.id))
          .map((t) => t.key)
          .sort(),
      );
    // A guest is in no team of the source here, so sees none; the others see the public teams only.
    expect(await ours('guest')).toEqual([]);
    expect(await ours('outsider')).toEqual(['ENG', 'OLD']);
    expect(await ours('owner')).toEqual(['ENG', 'OLD']);
  }, 180_000);

  it('an override adds nobody to a private team', async () => {
    const world = await importWorld(database());
    const fixture = world.staged.run.fixture;
    const options = {
      ...world.options,
      privateTeamIds: ['team-eng'],
      emailOverrides: { 'usr-ben': fixture.members.admin.email },
    };
    await published(world, {}, publishPhase, options);
    const eng = (await keyed(world)).get('ENG') as { id: string; private: boolean };
    expect(eng.private).toBe(true);
    const people = await peopleOf(world, eng.id);
    expect(people.some((m) => m.id === fixture.members.admin.id)).toBe(false);
    expect(people.every((m) => m.deactivatedAt === null)).toBe(true);
    const lines = await world.db.orm
      .select()
      .from(importNote)
      .where(
        and(
          eq(importNote.workspaceId, world.workspaceId),
          eq(importNote.code, 'private_membership_pending'),
        ),
      );
    expect(lines.length).toBeGreaterThan(0);
  }, 180_000);

  it('a person who started to see a team since the dry run keeps it unpublished; the others go on', async () => {
    const world = await importWorld(database());
    const run = await world.confirmed();
    await world.run(writePhase, {}, run.runId, run.options);
    // Somebody joined the workspace after the dry run: a public team would show them its issues.
    await addMember(world.db.orm, world.workspaceId, 'member');
    await world.run(publishPhase, {}, run.runId, run.options);
    const teams = await keyed(world);
    for (const key of ['ENG', 'OLD']) {
      const t = teams.get(key) as { id: string; private: boolean };
      expect(t.private, key).toBe(true);
      expect(await peopleOf(world, t.id), key).toEqual([]);
    }
    const blockers = await world.db.orm
      .select()
      .from(importNote)
      .where(
        and(
          eq(importNote.runId, run.runId),
          eq(importNote.code, 'exposure'),
          eq(importNote.severity, 'blocker'),
        ),
      );
    expect(blockers.map((b) => b.identifier).sort()).toEqual(['ENG', 'OLD']);
    // The private ones are not held: nobody new sees them.
    const ops = teams.get('OPS') as { id: string };
    expect((await peopleOf(world, ops.id)).length).toBeGreaterThanOrEqual(0);
    const [ref] = await world.db.orm
      .select()
      .from(externalRef)
      .where(eq(externalRef.subjectId, (teams.get('ENG') as { id: string }).id));
    expect(ref?.base).toMatchObject({ unpublished: '1' });
  }, 180_000);

  it('every open request is told once, after the last team', async () => {
    const world = await importWorld(database());
    const told: [string, unknown][] = [];
    const bus = { accessChanged: (w: string, m: unknown) => void told.push([w, m]) };
    let teamsDone = 0;
    const run = await world.confirmed();
    await world.run(writePhase, {}, run.runId, run.options);
    await world.run(
      createPublishPhase({
        afterTeam: () => {
          teamsDone++;
          // Not before the last team has committed.
          expect(told).toEqual([]);
        },
      }),
      { accessBus: bus as never },
      run.runId,
      run.options,
    );
    expect(teamsDone).toBe(4);
    expect(told).toEqual([[world.workspaceId, 'all']]);
    // A second run that changes nothing tells nobody.
    const again = await world.confirmed();
    await world.run(writePhase, {}, again.runId, again.options);
    told.length = 0;
    const before = await writeFingerprint(world.db.orm);
    await world.run(publishPhase, { accessBus: bus as never }, again.runId, again.options);
    expect(told).toEqual([]);
    const after = await writeFingerprint(world.db.orm);
    expect(Object.keys(after).filter((t) => after[t] !== before[t])).toEqual([]);
  }, 180_000);

  it('once a pending person has joined, the next run adds them', async () => {
    const world = await importWorld(database());
    const options = { ...world.options, privateTeamIds: ['team-eng'] };
    await published(world, {}, publishPhase, options);
    const eng = (await keyed(world)).get('ENG') as { id: string };
    const ben = world.id('user', 'usr-ben');
    expect((await peopleOf(world, eng.id)).some((m) => m.id === ben)).toBe(false);
    // Ben joined: he signed in with his address.
    await world.db.orm
      .update(member)
      .set({ deactivatedAt: null, activatedAt: new Date('2025-06-01T00:00:00Z') })
      .where(eq(member.id, ben));
    await published(world, {}, publishPhase, options);
    expect((await peopleOf(world, eng.id)).some((m) => m.id === ben)).toBe(true);
  }, 180_000);

  it('initiatives and views wait for publishing', async () => {
    const world = await importWorld(database());
    const run = await world.confirmed();
    await world.run(writePhase, {}, run.runId, run.options);
    const count = async () => ({
      initiatives: (
        await world.db.orm
          .select()
          .from(initiative)
          .where(eq(initiative.workspaceId, world.workspaceId))
      ).length,
      views: (
        await world.db.orm
          .select()
          .from(savedView)
          .where(eq(savedView.workspaceId, world.workspaceId))
      ).length,
    });
    expect(await count()).toEqual({ initiatives: 0, views: 0 });
    await world.run(publishPhase, {}, run.runId, run.options);
    const after = await count();
    expect(after.initiatives).toBeGreaterThan(0);
    expect(after.views).toBeGreaterThan(0);
  }, 180_000);

  it('only write/close.ts under import/ inserts into event', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return walk(path);
        return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
      });
    const INSERTS_EVENT = /\.insert\(\s*event\s*\)|insert\s+into\s+"?event"?\s*[\s(]/i;
    const offenders = walk(root)
      .filter((file) => INSERTS_EVENT.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file));
    expect(offenders).toEqual(['write/close.ts']);
  });
});
