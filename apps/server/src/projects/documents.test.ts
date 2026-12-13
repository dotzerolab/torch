import { document } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  archiveDocument,
  createDocument,
  getDocument,
  listDocuments,
  listProjectDocuments,
} from '../documents/service.ts';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import {
  addProjectTeam,
  archiveProject,
  createProject,
  getProject,
  removeProjectTeam,
} from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[projects/documents.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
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

describe.skipIf(!databaseUrl)('documents attached to a project', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const who = (name: Who) => actorOf(db, f, name);
    const project = async (teamIds: string[]) =>
      got(await createProject(db.orm, await who('owner'), { name: 'P', teamIds })).value;
    return { db, f, who, project, eng: f.teams.eng.id, ops: f.teams.ops.id };
  }

  it('a document with projectId of a project that lacks the team is 422', async () => {
    const w = await world();
    const onlyOps = await w.project([w.ops]);
    const member = await w.who('member');
    refusedWith(
      await createDocument(w.db.orm, member, {
        teamId: w.eng,
        title: 'Spec',
        projectId: onlyOps.id,
      }),
      422,
      'project_not_available',
    );
    const both = await w.project([w.eng, w.ops]);
    const ok = got(
      await createDocument(w.db.orm, member, { teamId: w.eng, title: 'Spec', projectId: both.id }),
    );
    expect(ok.value).toMatchObject({ teamId: w.eng, projectId: both.id });
  });

  it('a project the actor cannot see answers like one that does not exist (422 invalid_reference)', async () => {
    const w = await world();
    const secret = await w.project([w.ops, w.eng]);
    // The admin sees ENG and so sees the project; make one that only OPS holds and the admin cannot see.
    const hiddenFromAdmin = await w.project([w.ops]);
    const admin = await w.who('admin');
    refusedWith(
      await createDocument(w.db.orm, admin, {
        teamId: w.eng,
        title: 'x',
        projectId: hiddenFromAdmin.id,
      }),
      422,
      'invalid_reference',
    );
    refusedWith(
      await createDocument(w.db.orm, admin, {
        teamId: w.eng,
        title: 'x',
        projectId: '99999999-9999-4999-8999-999999999999',
      }),
      422,
      'invalid_reference',
    );
    got(await createDocument(w.db.orm, admin, { teamId: w.eng, title: 'x', projectId: secret.id }));
  });

  it('an archived project takes no new documents; the old ones stay', async () => {
    const w = await world();
    const p = await w.project([w.eng]);
    const owner = await w.who('owner');
    const kept = got(
      await createDocument(w.db.orm, owner, { teamId: w.eng, title: 'Old', projectId: p.id }),
    ).value;
    got(await archiveProject(w.db.orm, owner, p.id));
    refusedWith(
      await createDocument(w.db.orm, owner, { teamId: w.eng, title: 'New', projectId: p.id }),
      422,
      'project_not_available',
    );
    const listed = got(
      await listProjectDocuments(w.db.orm, owner, p.id, { includeArchived: false }),
    ).value;
    expect(listed.map((d) => d.id)).toEqual([kept.id]);
  });

  it("a person who sees the project through team B does not see team A's document in it", async () => {
    const w = await world();
    const p = await w.project([w.eng, w.ops]);
    const owner = await w.who('owner');
    const inOps = got(
      await createDocument(w.db.orm, owner, {
        teamId: w.ops,
        title: 'Private plan',
        projectId: p.id,
      }),
    ).value;
    const inEng = got(
      await createDocument(w.db.orm, owner, {
        teamId: w.eng,
        title: 'Public plan',
        projectId: p.id,
      }),
    ).value;

    const ids = async (who: Who) =>
      got(await listProjectDocuments(w.db.orm, await w.who(who), p.id, { includeArchived: false }))
        .value.map((d) => d.id)
        .sort();
    expect(await ids('owner')).toEqual([inOps.id, inEng.id].sort());
    expect(await ids('member')).toEqual([inOps.id, inEng.id].sort());
    expect(await ids('admin')).toEqual([inEng.id]);
    expect(await ids('guest')).toEqual([inEng.id]);
    // The document itself is still read by its team rule alone.
    refusedWith(await getDocument(w.db.orm, await w.who('admin'), inOps.id), 404);
    got(await getDocument(w.db.orm, await w.who('admin'), inEng.id));
  });

  it('the project list of documents is 404 for a project the actor does not see', async () => {
    const w = await world();
    const secret = await w.project([w.ops]);
    refusedWith(
      await listProjectDocuments(w.db.orm, await w.who('admin'), secret.id, {
        includeArchived: false,
      }),
      404,
      'not_found',
    );
    refusedWith(
      await listProjectDocuments(w.db.orm, await w.who('admin'), 'nope', {
        includeArchived: false,
      }),
      404,
    );
  });

  it('the document stays in the per-team shape: its team list shows it, and the team rule decides who writes', async () => {
    const w = await world();
    const p = await w.project([w.eng]);
    const member = await w.who('member');
    const guest = await w.who('guest');
    const doc = got(
      await createDocument(w.db.orm, member, { teamId: w.eng, title: 'Spec', projectId: p.id }),
    ).value;
    const inTeam = got(
      await listDocuments(w.db.orm, guest, w.eng, { includeArchived: false }),
    ).value;
    expect(inTeam.map((d) => d.id)).toEqual([doc.id]);
    expect(inTeam[0]?.projectId).toBe(p.id);
    refusedWith(
      await createDocument(w.db.orm, guest, { teamId: w.eng, title: 'x', projectId: p.id }),
      403,
    );
    const loose = got(
      await createDocument(w.db.orm, member, { teamId: w.eng, title: 'Loose' }),
    ).value;
    expect(loose.projectId).toBeNull();
    // ?projectId= narrows the team list.
    const only = got(
      await listDocuments(w.db.orm, guest, w.eng, { includeArchived: false, projectId: p.id }),
    ).value;
    expect(only.map((d) => d.id)).toEqual([doc.id]);
  });

  it('archived documents are listed only with includeArchived', async () => {
    const w = await world();
    const p = await w.project([w.eng]);
    const owner = await w.who('owner');
    const doc = got(
      await createDocument(w.db.orm, owner, { teamId: w.eng, title: 'Spec', projectId: p.id }),
    ).value;
    got(await archiveDocument(w.db.orm, owner, doc.id, true));
    expect(
      got(await listProjectDocuments(w.db.orm, owner, p.id, { includeArchived: false })).value,
    ).toEqual([]);
    expect(
      got(await listProjectDocuments(w.db.orm, owner, p.id, { includeArchived: true })).value.map(
        (d) => d.id,
      ),
    ).toEqual([doc.id]);
  });

  it('removing a team from a project that has its documents is 409 team_in_use, archived ones count', async () => {
    const w = await world();
    const p = await w.project([w.eng, w.ops]);
    const owner = await w.who('owner');
    const doc = got(
      await createDocument(w.db.orm, owner, { teamId: w.ops, title: 'Spec', projectId: p.id }),
    ).value;
    got(await archiveDocument(w.db.orm, owner, doc.id, true));
    refusedWith(await removeProjectTeam(w.db.orm, owner, p.id, w.ops), 409, 'team_in_use');
    await w.db.orm.update(document).set({ projectId: null }).where(eq(document.id, doc.id));
    got(await removeProjectTeam(w.db.orm, owner, p.id, w.ops));
  });

  it('a document create racing a team removal never leaves a document in a project that lost its team', async () => {
    for (let round = 0; round < 5; round++) {
      const w = await world();
      const p = await w.project([w.eng, w.ops]);
      const owner = await w.who('owner');
      const [removed, created] = await Promise.all([
        removeProjectTeam(w.db.orm, owner, p.id, w.ops),
        createDocument(w.db.orm, owner, { teamId: w.ops, title: 'Race', projectId: p.id }),
      ]);
      const seen = got(await getProject(w.db.orm, owner, p.id)).value;
      const stillThere = seen.teamIds.includes(w.ops);
      const rows = await w.db.orm.select().from(document).where(eq(document.projectId, p.id));
      // Either the document got in and the removal was refused, or the removal won and the document was refused.
      expect(
        rows.length === 0 || stillThere,
        JSON.stringify({ removed: removed.ok, created: created.ok }),
      ).toBe(true);
      expect(removed.ok !== created.ok).toBe(true);
    }
  });

  it('a team added to a project can then hold documents', async () => {
    const w = await world();
    const p = await w.project([w.eng]);
    const owner = await w.who('owner');
    refusedWith(
      await createDocument(w.db.orm, owner, { teamId: w.ops, title: 'x', projectId: p.id }),
      422,
    );
    got(await addProjectTeam(w.db.orm, owner, p.id, w.ops));
    got(await createDocument(w.db.orm, owner, { teamId: w.ops, title: 'x', projectId: p.id }));
  });

  describe('GET /projects/:id/documents', () => {
    it('answers the documents of the teams the caller sees, 404 for a hidden project, never cached', async () => {
      const w = await world();
      const t = createAuthTestApp(w.db);
      const p = await w.project([w.eng, w.ops]);
      const owner = await w.who('owner');
      got(
        await createDocument(w.db.orm, owner, {
          teamId: w.ops,
          title: 'Private plan',
          projectId: p.id,
        }),
      );
      const open = got(
        await createDocument(w.db.orm, owner, {
          teamId: w.eng,
          title: 'Public plan',
          projectId: p.id,
        }),
      ).value;
      const secret = await w.project([w.ops]);
      const cookie = async (who: 'admin' | 'owner') =>
        (await openSession(w.db.orm, w.f.workspaceId, w.f.members[who].id)).cookie;
      const base = `/api/w/${w.f.workspaceId}/projects`;

      const asAdmin = await t.get(`${base}/${p.id}/documents`, { cookie: await cookie('admin') });
      expect(asAdmin.status).toBe(200);
      expect(asAdmin.headers.get('cache-control')).toBe('no-store');
      const json = (await asAdmin.json()) as { documents: { id: string; body?: string }[] };
      expect(json.documents.map((d) => d.id)).toEqual([open.id]);
      expect(json.documents[0]).not.toHaveProperty('body');
      expect(
        (await t.get(`${base}/${secret.id}/documents`, { cookie: await cookie('admin') })).status,
      ).toBe(404);
      const asOwner = await t.get(`${base}/${p.id}/documents`, { cookie: await cookie('owner') });
      expect(((await asOwner.json()) as { documents: unknown[] }).documents).toHaveLength(2);
    });
  });
});
