import { initiativeProject } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createProject, updateProject } from '../projects/service.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import {
  archiveInitiative,
  createInitiative,
  getInitiative,
  listInitiatives,
  setInitiativeProjects,
  unarchiveInitiative,
  updateInitiative,
} from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[initiatives/service.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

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

describe.skipIf(!databaseUrl)('initiatives', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const who = (name: Who) => actorOf(db, f, name);
    const project = async (
      name: string,
      teamIds: string[],
      status: 'backlog' | 'started' | 'completed' = 'backlog',
    ) => got(await createProject(db.orm, await who('owner'), { name, teamIds, status })).value;
    return { db, f, who, project, eng: f.teams.eng.id, ops: f.teams.ops.id };
  }

  it('a guest gets 403 on every initiative call', async () => {
    const w = await world();
    const guest = await w.who('guest');
    const made = got(
      await createInitiative(w.db.orm, await w.who('admin'), { name: 'Goal' }),
    ).value;
    refusedWith(await createInitiative(w.db.orm, guest, { name: 'x' }), 403, 'forbidden');
    refusedWith(await getInitiative(w.db.orm, guest, made.id), 403);
    refusedWith(await listInitiatives(w.db.orm, guest, {}), 403);
    refusedWith(await updateInitiative(w.db.orm, guest, made.id, { name: 'x' }), 403);
    refusedWith(await archiveInitiative(w.db.orm, guest, made.id), 403);
    refusedWith(await setInitiativeProjects(w.db.orm, guest, made.id, []), 403);
  });

  it('a member cannot create (403), an owner or admin can; the initiative owner edits it, another member cannot', async () => {
    const w = await world();
    refusedWith(await createInitiative(w.db.orm, await w.who('member'), { name: 'x' }), 403);
    const made = got(
      await createInitiative(w.db.orm, await w.who('admin'), {
        name: 'Goal',
        ownerId: w.f.members.member.id,
      }),
    ).value;
    expect(made).toMatchObject({ name: 'Goal', ownerId: w.f.members.member.id, archivedAt: null });
    got(
      await updateInitiative(w.db.orm, await w.who('member'), made.id, {
        name: 'Renamed',
        description: 'd',
      }),
    );
    got(await setInitiativeProjects(w.db.orm, await w.who('member'), made.id, []));
    got(await archiveInitiative(w.db.orm, await w.who('member'), made.id));
    const outsider = await w.who('outsider');
    refusedWith(await updateInitiative(w.db.orm, outsider, made.id, { name: 'x' }), 403);
    refusedWith(await archiveInitiative(w.db.orm, outsider, made.id), 403);
    refusedWith(await setInitiativeProjects(w.db.orm, outsider, made.id, []), 403);
    // Reading is open to everyone who is not a guest.
    expect(got(await getInitiative(w.db.orm, outsider, made.id)).value.name).toBe('Renamed');
    got(await unarchiveInitiative(w.db.orm, await w.who('owner'), made.id));
  });

  it('owner must be a non-guest, active person of the workspace', async () => {
    const w = await world();
    const admin = await w.who('admin');
    refusedWith(
      await createInitiative(w.db.orm, admin, { name: 'x', ownerId: w.f.members.guest.id }),
      422,
      'invalid_reference',
    );
    refusedWith(
      await createInitiative(w.db.orm, admin, {
        name: 'x',
        ownerId: '99999999-9999-4999-8999-999999999999',
      }),
      422,
    );
    const made = got(await createInitiative(w.db.orm, admin, { name: 'x' })).value;
    refusedWith(
      await updateInitiative(w.db.orm, admin, made.id, { ownerId: w.f.members.guest.id }),
      422,
    );
    got(await updateInitiative(w.db.orm, admin, made.id, { ownerId: w.f.members.member.id }));
    got(await updateInitiative(w.db.orm, admin, made.id, { ownerId: null }));
    expect(got(await getInitiative(w.db.orm, admin, made.id)).value.ownerId).toBeNull();
  });

  it('an initiative linking a hidden project shows the visible ones and its counts exclude the hidden project (an admin who cannot see the private team sees the same)', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const open = await w.project('Open', [w.eng], 'started');
    const secret = await w.project('Secret', [w.ops], 'completed');
    const mixed = await w.project('Mixed', [w.eng, w.ops], 'started');
    const made = got(await createInitiative(w.db.orm, owner, { name: 'Goal' })).value;
    got(await setInitiativeProjects(w.db.orm, owner, made.id, [open.id, secret.id, mixed.id]));

    // Progress: Open 1 of 2 done; Mixed has one done ENG issue and three private OPS issues.
    await makeIssue(w.db, w.f, w.eng, 'o1', {
      projectId: open.id,
      stateId: w.f.states.eng.completed.id,
    });
    await makeIssue(w.db, w.f, w.eng, 'o2', { projectId: open.id });
    await makeIssue(w.db, w.f, w.eng, 'm1', {
      projectId: mixed.id,
      stateId: w.f.states.eng.completed.id,
    });
    for (const title of ['p1', 'p2', 'p3'])
      await makeIssue(w.db, w.f, w.ops, title, { projectId: mixed.id });

    const asOwner = got(await getInitiative(w.db.orm, owner, made.id)).value;
    expect(asOwner.projects.map((p) => p.id).sort()).toEqual([open.id, secret.id, mixed.id].sort());
    expect(asOwner.rollup).toMatchObject({
      projectCount: 3,
      statusCounts: { backlog: 0, planned: 0, started: 2, paused: 0, completed: 1, canceled: 0 },
    });
    // Owner sees Mixed at 1 of 4, Open at 1 of 2, Secret (completed, no issues) counts as done: (0.5 + 0.25 + 1) / 3.
    expect(asOwner.rollup.averageProgress).toBeCloseTo((0.5 + 0.25 + 1) / 3, 4);

    for (const name of ['admin'] as const) {
      const who = await w.who(name);
      const seen = got(await getInitiative(w.db.orm, who, made.id)).value;
      expect(seen.projects.map((p) => p.id).sort(), name).toEqual([open.id, mixed.id].sort());
      expect(JSON.stringify(seen), name).not.toContain(secret.id);
      expect(seen.rollup.projectCount).toBe(2);
      expect(seen.rollup.statusCounts).toMatchObject({ started: 2, completed: 0 });
      // Mixed counts as 1 of 1 (only its ENG issue), Open 1 of 2: the hidden issues move nothing.
      expect(seen.rollup.averageProgress).toBeCloseTo((0.5 + 1) / 2, 4);
      const listed = got(await listInitiatives(w.db.orm, who, {})).value.initiatives[0];
      expect(listed?.rollup).toEqual(seen.rollup);
      expect(listed?.projectIds.sort()).toEqual([open.id, mixed.id].sort());
    }
  });

  it('a project that is archived leaves the rollup; an initiative whose projects are all hidden is empty, not missing', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const secret = await w.project('Secret', [w.ops]);
    const gone = await w.project('Gone', [w.eng]);
    const made = got(await createInitiative(w.db.orm, owner, { name: 'Goal' })).value;
    got(await setInitiativeProjects(w.db.orm, owner, made.id, [secret.id, gone.id]));
    const admin = await w.who('admin');
    expect(got(await getInitiative(w.db.orm, admin, made.id)).value.rollup.projectCount).toBe(1);
    got(await updateProject(w.db.orm, owner, gone.id, { status: 'canceled' }));
    const { archiveProject } = await import('../projects/service.ts');
    got(await archiveProject(w.db.orm, owner, gone.id));
    const seen = got(await getInitiative(w.db.orm, admin, made.id)).value;
    expect(seen.projects).toEqual([]);
    expect(seen.rollup).toMatchObject({ projectCount: 0, averageProgress: 0 });
    expect(got(await listInitiatives(w.db.orm, admin, {})).value.initiatives).toHaveLength(1);
  });

  it('linking a project the actor cannot see is 404, and nothing is linked', async () => {
    const w = await world();
    const admin = await w.who('admin');
    const secret = await w.project('Secret', [w.ops]);
    const open = await w.project('Open', [w.eng]);
    const made = got(await createInitiative(w.db.orm, admin, { name: 'Goal' })).value;
    refusedWith(
      await setInitiativeProjects(w.db.orm, admin, made.id, [open.id, secret.id]),
      404,
      'not_found',
    );
    refusedWith(
      await setInitiativeProjects(w.db.orm, admin, made.id, [
        '99999999-9999-4999-8999-999999999999',
      ]),
      404,
    );
    expect(
      await w.db.orm
        .select()
        .from(initiativeProject)
        .where(eq(initiativeProject.initiativeId, made.id)),
    ).toEqual([]);
  });

  it('replacing the list keeps the links to projects the actor cannot see', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const secret = await w.project('Secret', [w.ops]);
    const a = await w.project('A', [w.eng]);
    const b = await w.project('B', [w.eng]);
    const made = got(await createInitiative(w.db.orm, owner, { name: 'Goal' })).value;
    got(await setInitiativeProjects(w.db.orm, owner, made.id, [secret.id, a.id]));
    const admin = await w.who('admin');
    got(await setInitiativeProjects(w.db.orm, admin, made.id, [b.id]));
    const links = await w.db.orm
      .select()
      .from(initiativeProject)
      .where(eq(initiativeProject.initiativeId, made.id));
    expect(links.map((l) => l.projectId).sort()).toEqual([secret.id, b.id].sort());
    expect(
      got(await getInitiative(w.db.orm, owner, made.id))
        .value.projects.map((p) => p.id)
        .sort(),
    ).toEqual([secret.id, b.id].sort());
  });

  it('an initiative of another workspace is 404', async () => {
    const w = await world();
    const other = await createWorkspaceFixture(w.db.orm);
    const foreign = got(
      await createInitiative(w.db.orm, await actorOf(w.db, other, 'owner'), { name: 'Elsewhere' }),
    ).value;
    refusedWith(await getInitiative(w.db.orm, await w.who('owner'), foreign.id), 404);
    refusedWith(
      await updateInitiative(w.db.orm, await w.who('owner'), foreign.id, { name: 'x' }),
      404,
    );
    refusedWith(await getInitiative(w.db.orm, await w.who('owner'), 'nope'), 404);
  });

  it('list hides archived initiatives unless asked, and a replay of create writes one', async () => {
    const w = await world();
    const admin = await w.who('admin');
    const a = got(
      await createInitiative(w.db.orm, admin, { name: 'A' }, { idempotencyKey: 'i-1' }),
    ).value;
    const again = got(
      await createInitiative(w.db.orm, admin, { name: 'A' }, { idempotencyKey: 'i-1' }),
    );
    expect(again.replayed).toBe(true);
    expect(again.value.id).toBe(a.id);
    got(await archiveInitiative(w.db.orm, admin, a.id));
    expect(got(await listInitiatives(w.db.orm, admin, {})).value.initiatives).toEqual([]);
    expect(
      got(await listInitiatives(w.db.orm, admin, { includeArchived: true })).value.initiatives,
    ).toHaveLength(1);
  });
});
