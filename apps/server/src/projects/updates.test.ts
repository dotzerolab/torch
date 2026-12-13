import { project, projectUpdate } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { loadClientActor } from '../permissions/load-actor.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createProject, getProject } from './service.ts';
import { deleteUpdate, editUpdate, listUpdates, postUpdate } from './updates.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[projects/updates.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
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

describe.skipIf(!databaseUrl)('project updates and health', () => {
  const getDb = useSharedDatabase();

  async function world(teams: 'eng' | 'ops' | 'both' = 'eng') {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const who = (name: Who) => actorOf(db, f, name);
    const teamIds =
      teams === 'eng'
        ? [f.teams.eng.id]
        : teams === 'ops'
          ? [f.teams.ops.id]
          : [f.teams.eng.id, f.teams.ops.id];
    const p = got(await createProject(db.orm, await who('owner'), { name: 'P', teamIds })).value;
    const stored = async () => {
      const [row] = await db.orm.select().from(project).where(eq(project.id, p.id));
      if (!row) throw new Error('project vanished');
      return row;
    };
    return { db, f, who, p, stored };
  }

  it('posting sets project.health and health_at in the same transaction', async () => {
    const w = await world();
    expect((await w.stored()).health).toBeNull();
    const posted = got(
      await postUpdate(w.db.orm, await w.who('member'), w.p.id, {
        health: 'at_risk',
        body: 'Late',
      }),
    );
    const row = await w.stored();
    expect(row.health).toBe('at_risk');
    expect(row.healthAt?.toISOString()).toBe(posted.value.createdAt);
    expect(posted.value).toMatchObject({
      body: 'Late',
      health: 'at_risk',
      editedAt: null,
      deletedAt: null,
    });
    const next = got(
      await postUpdate(w.db.orm, await w.who('admin'), w.p.id, { health: 'on_track', body: '' }),
    );
    expect((await w.stored()).health).toBe('on_track');
    expect((await w.stored()).healthAt?.toISOString()).toBe(next.value.createdAt);
    expect(got(await getProject(w.db.orm, await w.who('owner'), w.p.id)).value.health).toBe(
      'on_track',
    );
  });

  it('deleting the newest update recomputes health from the previous; none left gives null', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const a = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'off_track', body: 'a' }),
    ).value;
    const b = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'b' }),
    ).value;
    // Deleting an older one changes nothing.
    got(await deleteUpdate(w.db.orm, owner, a.id));
    expect((await w.stored()).health).toBe('on_track');
    const c = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'at_risk', body: 'c' }),
    ).value;
    expect((await w.stored()).health).toBe('at_risk');
    got(await deleteUpdate(w.db.orm, owner, c.id));
    const afterC = await w.stored();
    expect(afterC.health).toBe('on_track');
    expect(afterC.healthAt?.toISOString()).toBe(b.createdAt);
    got(await deleteUpdate(w.db.orm, owner, b.id));
    const empty = await w.stored();
    expect(empty.health).toBeNull();
    expect(empty.healthAt).toBeNull();
  });

  it('editing the health of the newest update moves the project health; an older one does not', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const a = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'off_track', body: 'a' }),
    ).value;
    const b = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'b' }),
    ).value;
    got(await editUpdate(w.db.orm, owner, a.id, { health: 'at_risk' }));
    expect((await w.stored()).health).toBe('on_track');
    got(await editUpdate(w.db.orm, owner, b.id, { health: 'off_track' }));
    expect((await w.stored()).health).toBe('off_track');
  });

  it('a deleted update is a tombstone: body blank, still listed, never edited again', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const a = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'secret text' }),
    ).value;
    got(await deleteUpdate(w.db.orm, owner, a.id));
    got(await deleteUpdate(w.db.orm, owner, a.id));
    const listed = got(await listUpdates(w.db.orm, owner, w.p.id, {})).value.updates;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ body: '', deletedAt: expect.any(String) });
    const [row] = await w.db.orm.select().from(projectUpdate).where(eq(projectUpdate.id, a.id));
    expect(row?.body).toBe('');
    refusedWith(await editUpdate(w.db.orm, owner, a.id, { body: 'again' }), 404);
  });

  it('a non-author member cannot edit (403), an admin can delete, the author can edit', async () => {
    const w = await world();
    const posted = got(
      await postUpdate(w.db.orm, await w.who('member'), w.p.id, {
        health: 'on_track',
        body: 'mine',
      }),
    ).value;
    refusedWith(
      await editUpdate(w.db.orm, await w.who('owner'), posted.id, { body: 'x' }),
      403,
      'forbidden',
    );
    refusedWith(await editUpdate(w.db.orm, await w.who('admin'), posted.id, { body: 'x' }), 403);
    got(await editUpdate(w.db.orm, await w.who('member'), posted.id, { body: 'fixed' }));
    // A member who is neither the author nor an admin cannot delete.
    const other = got(
      await postUpdate(w.db.orm, await w.who('owner'), w.p.id, { health: 'on_track', body: 'o' }),
    ).value;
    refusedWith(await deleteUpdate(w.db.orm, await w.who('member'), other.id), 403);
    got(await deleteUpdate(w.db.orm, await w.who('admin'), posted.id));
  });

  it("a guest cannot post, edit or delete someone else's update, but reads the list", async () => {
    const w = await world();
    const guest = await w.who('guest');
    refusedWith(
      await postUpdate(w.db.orm, guest, w.p.id, { health: 'on_track', body: 'x' }),
      403,
      'forbidden',
    );
    const posted = got(
      await postUpdate(w.db.orm, await w.who('owner'), w.p.id, { health: 'on_track', body: 'x' }),
    ).value;
    refusedWith(await editUpdate(w.db.orm, guest, posted.id, { body: 'y' }), 403);
    refusedWith(await deleteUpdate(w.db.orm, guest, posted.id), 403);
    expect(got(await listUpdates(w.db.orm, guest, w.p.id, {})).value.updates).toHaveLength(1);
  });

  it('an edited update keeps edited_at; an edit that changes nothing does not stamp it', async () => {
    const w = await world();
    const member = await w.who('member');
    const posted = got(
      await postUpdate(w.db.orm, member, w.p.id, { health: 'on_track', body: 'v1' }),
    ).value;
    got(await editUpdate(w.db.orm, member, posted.id, { body: 'v1' }));
    let [row] = await w.db.orm.select().from(projectUpdate).where(eq(projectUpdate.id, posted.id));
    expect(row?.editedAt).toBeNull();
    got(await editUpdate(w.db.orm, member, posted.id, { body: 'v2' }));
    [row] = await w.db.orm.select().from(projectUpdate).where(eq(projectUpdate.id, posted.id));
    expect(row?.editedAt).not.toBeNull();
    expect(row?.body).toBe('v2');
    const listed = got(await listUpdates(w.db.orm, member, w.p.id, {})).value.updates[0];
    expect(listed?.editedAt).toBe(row?.editedAt?.toISOString());
  });

  it('body over 20000 is 400, 20000 is fine', async () => {
    const w = await world();
    const owner = await w.who('owner');
    refusedWith(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'x'.repeat(20_001) }),
      400,
      'invalid_input',
    );
    got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'x'.repeat(20_000) }),
    );
    refusedWith(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'fine' as never, body: '' }),
      400,
    );
  });

  it("a hidden project's updates are 404 on every call", async () => {
    const w = await world('ops');
    const owner = await w.who('owner');
    const posted = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'x' }),
    ).value;
    const admin = await w.who('admin');
    refusedWith(await listUpdates(w.db.orm, admin, w.p.id, {}), 404, 'not_found');
    refusedWith(await postUpdate(w.db.orm, admin, w.p.id, { health: 'on_track', body: 'x' }), 404);
    refusedWith(await editUpdate(w.db.orm, admin, posted.id, { body: 'x' }), 404);
    refusedWith(await deleteUpdate(w.db.orm, admin, posted.id), 404);
    refusedWith(await deleteUpdate(w.db.orm, admin, 'not-an-id'), 404);
  });

  it('on a project seen through one team: reading is fine, posting is 403, an admin can still delete', async () => {
    const w = await world('both');
    const owner = await w.who('owner');
    const posted = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'x' }),
    ).value;
    const admin = await w.who('admin');
    expect(got(await listUpdates(w.db.orm, admin, w.p.id, {})).value.updates).toHaveLength(1);
    refusedWith(await postUpdate(w.db.orm, admin, w.p.id, { health: 'on_track', body: 'x' }), 403);
    got(await deleteUpdate(w.db.orm, admin, posted.id));
  });

  it('a guest does not see the author of an update when they share no team with them', async () => {
    const w = await world('both');
    got(
      await postUpdate(w.db.orm, await w.who('owner'), w.p.id, { health: 'on_track', body: 'x' }),
    );
    const stranger = await addMember(w.db.orm, w.f.workspaceId, 'member', {
      teamIds: [w.f.teams.ops.id],
    });
    const strangerActor = await loadClientActor(w.db.orm, w.f.workspaceId, stranger.id, 'web');
    if (!strangerActor) throw new Error('setup');
    const hidden = got(
      await postUpdate(w.db.orm, strangerActor, w.p.id, { health: 'on_track', body: 'y' }),
    ).value;
    const seen = got(await listUpdates(w.db.orm, await w.who('guest'), w.p.id, {})).value.updates;
    // The guest shares ENG with the owner and nothing with the stranger.
    expect(seen.map((u) => u.authorId)).toEqual([null, w.f.members.owner.id]);
    expect(hidden.authorId).toBe(stranger.id);
    const asOwner = got(await listUpdates(w.db.orm, await w.who('owner'), w.p.id, {})).value
      .updates;
    expect(asOwner.map((u) => u.authorId)).toEqual([stranger.id, w.f.members.owner.id]);
  });

  it('lists newest first and pages with a cursor', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const ids: string[] = [];
    for (const body of ['1', '2', '3']) {
      ids.push(
        got(await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body })).value.id,
      );
    }
    const first = got(await listUpdates(w.db.orm, owner, w.p.id, { limit: 2 })).value;
    expect(first.updates.map((u) => u.id)).toEqual([ids[2], ids[1]]);
    expect(first.nextCursor).not.toBeNull();
    const second = got(
      await listUpdates(w.db.orm, owner, w.p.id, { limit: 2, cursor: first.nextCursor ?? '' }),
    ).value;
    expect(second.updates.map((u) => u.id)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeNull();
    refusedWith(await listUpdates(w.db.orm, owner, w.p.id, { cursor: 'nope' }), 400);
    refusedWith(await listUpdates(w.db.orm, owner, w.p.id, { limit: 101 }), 400);
  });

  it('two updates posted at once leave the health of the newest', async () => {
    const w = await world();
    const owner = await w.who('owner');
    await Promise.all([
      postUpdate(w.db.orm, owner, w.p.id, { health: 'off_track', body: 'a' }),
      postUpdate(w.db.orm, owner, w.p.id, { health: 'at_risk', body: 'b' }),
    ]);
    const rows = await w.db.orm
      .select()
      .from(projectUpdate)
      .where(eq(projectUpdate.projectId, w.p.id))
      .orderBy(projectUpdate.createdAt, projectUpdate.id);
    expect((await w.stored()).health).toBe(rows.at(-1)?.health);
  });
});
