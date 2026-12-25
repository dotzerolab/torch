import {
  document,
  type EmbeddedFileOwnerType,
  embeddedFile,
  initiative,
  issue,
  project,
  projectTeam,
  projectUpdate,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { importedFileKeyOf } from '../../files/keys.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../../test/fixtures.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { LINEAR_HTTP } from '../phase.ts';
import { readEmbeddedFile } from './embedded.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[import/files/embedded.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const WHO: Who[] = ['owner', 'admin', 'member', 'guest', 'outsider'];
const SOURCE = 'https://uploads.linear.app/org/file.png';

describe.skipIf(!databaseUrl)('readEmbeddedFile', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f: WorkspaceFixture = await createWorkspaceFixture(db.orm);
    const storage = createFakeStorage();
    const actors = Object.fromEntries(
      await Promise.all(WHO.map(async (who) => [who, await actorOf(db, f, who)] as const)),
    ) as Record<Who, Awaited<ReturnType<typeof actorOf>>>;
    const ws = f.workspaceId;

    /** The owners a file can belong to, made fresh for this world. */
    const owners = {
      engIssue: f.issues.eng[0]?.id as string,
      opsIssue: f.issues.ops[0]?.id as string,
      engDocument: await makeDocument(f.teams.eng.id),
      opsDocument: await makeDocument(f.teams.ops.id),
      engProject: await makeProject([f.teams.eng.id]),
      opsProject: await makeProject([f.teams.ops.id]),
      mixedProject: await makeProject([f.teams.eng.id, f.teams.ops.id]),
    };
    const engUpdate = await makeUpdate(owners.engProject);
    const opsUpdate = await makeUpdate(owners.opsProject);
    const anInitiative = await makeInitiative();

    async function makeDocument(teamId: string) {
      const [row] = await db.orm
        .insert(document)
        .values({
          workspaceId: ws,
          teamId,
          title: 'Doc',
          createdBy: f.members.owner.id,
          updatedBy: f.members.owner.id,
        })
        .returning({ id: document.id });
      return row?.id as string;
    }
    async function makeProject(teamIds: string[]) {
      const [row] = await db.orm
        .insert(project)
        .values({ workspaceId: ws, name: 'Project', createdBy: f.members.owner.id })
        .returning({ id: project.id });
      const id = row?.id as string;
      await db.orm
        .insert(projectTeam)
        .values(teamIds.map((teamId) => ({ workspaceId: ws, projectId: id, teamId })));
      return id;
    }
    async function makeUpdate(projectId: string) {
      const [row] = await db.orm
        .insert(projectUpdate)
        .values({
          workspaceId: ws,
          projectId,
          authorId: f.members.owner.id,
          health: 'on_track',
          body: 'Update',
        })
        .returning({ id: projectUpdate.id });
      return row?.id as string;
    }
    async function makeInitiative() {
      const [row] = await db.orm
        .insert(initiative)
        .values({ workspaceId: ws, name: 'Initiative', ownerId: f.members.owner.id })
        .returning({ id: initiative.id });
      return row?.id as string;
    }

    let n = 0;
    async function file(
      ownerType: EmbeddedFileOwnerType,
      ownerId: string,
      over: Partial<typeof embeddedFile.$inferInsert> = {},
    ) {
      n += 1;
      const id = crypto.randomUUID();
      const ready = over.status === undefined || over.status === 'ready';
      await db.orm.insert(embeddedFile).values({
        id,
        workspaceId: ws,
        ownerType,
        ownerId,
        sourceKey: `${SOURCE}?n=${n}`,
        ...(ready
          ? {
              fileName: 'photo.png',
              contentType: 'image/png',
              sizeBytes: 10,
              storageKey: importedFileKeyOf(ws, id),
              status: 'ready',
              readyAt: new Date(),
            }
          : {}),
        ...over,
      });
      return id;
    }
    const read = (who: Who, id: string, opts: { inline?: boolean } = {}, http = LINEAR_HTTP) =>
      readEmbeddedFile(db.orm, storage, http, actors[who], id, { inline: opts.inline ?? false });
    return { db, f, storage, actors, owners, engUpdate, opsUpdate, anInitiative, file, read, ws };
  }

  // who may see what: the owner of the file decides, as it does for the text itself
  const VISIBLE: Record<string, Record<Who, boolean>> = {
    // The public team: everybody who is not a guest sees it, and the guest is a member of it.
    engIssue: { owner: true, admin: true, member: true, guest: true, outsider: true },
    engDocument: { owner: true, admin: true, member: true, guest: true, outsider: true },
    engProject: { owner: true, admin: true, member: true, guest: true, outsider: true },
    engUpdate: { owner: true, admin: true, member: true, guest: true, outsider: true },
    // The private team: its members only.
    opsIssue: { owner: true, admin: false, member: true, guest: false, outsider: false },
    opsDocument: { owner: true, admin: false, member: true, guest: false, outsider: false },
    opsProject: { owner: true, admin: false, member: true, guest: false, outsider: false },
    opsUpdate: { owner: true, admin: false, member: true, guest: false, outsider: false },
    // A project is seen through any one of its teams.
    mixedProject: { owner: true, admin: true, member: true, guest: true, outsider: true },
    // An initiative: everybody but a guest.
    initiative: { owner: true, admin: true, member: true, guest: false, outsider: true },
  };
  const OWNER_TYPE: Record<string, EmbeddedFileOwnerType> = {
    engIssue: 'issue',
    opsIssue: 'issue',
    engDocument: 'document',
    opsDocument: 'document',
    engProject: 'project',
    opsProject: 'project',
    mixedProject: 'project',
    engUpdate: 'project_update',
    opsUpdate: 'project_update',
    initiative: 'initiative',
  };

  it('a ready file is read by exactly the people who see the text it belongs to, each role and each kind of owner', async () => {
    const w = await world();
    const ownerIds: Record<string, string> = {
      ...w.owners,
      engUpdate: w.engUpdate,
      opsUpdate: w.opsUpdate,
      initiative: w.anInitiative,
    };
    for (const [name, rule] of Object.entries(VISIBLE)) {
      const id = await w.file(OWNER_TYPE[name] as EmbeddedFileOwnerType, ownerIds[name] as string);
      for (const who of WHO) {
        const result = await w.read(who, id);
        if (rule[who]) {
          expect(result, `${name} as ${who}`).toMatchObject({
            ok: true,
            value: { kind: 'stored' },
          });
        } else {
          expect(result, `${name} as ${who}`).toMatchObject({ ok: false, status: 404 });
        }
      }
    }
  });

  it('every refusal is the same answer: a file that is not there, one of another workspace, one nobody sees', async () => {
    const w = await world();
    const other = await world();
    const hidden = await w.file('issue', w.owners.opsIssue);
    const foreign = await other.file('issue', other.owners.engIssue);
    const answers = [
      await w.read('guest', hidden),
      await w.read('owner', crypto.randomUUID()),
      await w.read('owner', 'not-an-id'),
      await w.read('owner', foreign),
    ];
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ ok: false, status: 404, code: 'not_found' });
  });

  it('a person removed from the private team gets 404 at the next read', async () => {
    const w = await world();
    const id = await w.file('issue', w.owners.opsIssue);
    expect(await w.read('member', id)).toMatchObject({ ok: true });

    await w.db.orm
      .delete(teamMember)
      .where(
        and(
          eq(teamMember.memberId, w.f.members.member.id),
          eq(teamMember.teamId, w.f.teams.ops.id),
        ),
      );

    // The actor of the request still says "member of ops"; the database says otherwise, and the database wins.
    expect(await w.read('member', id)).toMatchObject({ ok: false, status: 404 });
  });

  it('an owner that does not exist yet: 404, for everybody', async () => {
    const w = await world();
    for (const type of ['issue', 'document', 'project', 'project_update', 'initiative'] as const) {
      const id = await w.file(type, crypto.randomUUID());
      for (const who of WHO) {
        expect(await w.read(who, id), `${type} as ${who}`).toMatchObject({
          ok: false,
          status: 404,
        });
      }
    }
  });

  it('a deleted project update shows no file; an archived project and issue still do', async () => {
    const w = await world();
    const id = await w.file('project_update', w.engUpdate);
    expect(await w.read('member', id)).toMatchObject({ ok: true });
    await w.db.orm
      .update(projectUpdate)
      .set({ deletedAt: new Date() })
      .where(eq(projectUpdate.id, w.engUpdate));
    expect(await w.read('member', id)).toMatchObject({ ok: false, status: 404 });

    const projectFile = await w.file('project', w.owners.engProject);
    await w.db.orm
      .update(project)
      .set({ archivedAt: new Date() })
      .where(eq(project.id, w.owners.engProject));
    expect(await w.read('member', projectFile)).toMatchObject({ ok: true });
    const issueFile = await w.file('issue', w.owners.engIssue);
    await w.db.orm
      .update(issue)
      .set({ archivedAt: new Date() })
      .where(eq(issue.id, w.owners.engIssue));
    expect(await w.read('member', issueFile)).toMatchObject({ ok: true });
  });

  // ---- what is read

  it('a ready file is a signed address of 60 seconds for the key of its own row', async () => {
    const w = await world();
    const id = await w.file('issue', w.owners.engIssue);
    const result = await w.read('member', id);
    expect(result).toMatchObject({ ok: true, value: { kind: 'stored' } });
    const url = (result as { value: { url: string } }).value.url;
    expect(url).toContain(importedFileKeyOf(w.ws, id));
    expect(url).toContain('expires=60');
    expect(w.storage.urlsMinted).toEqual([url]);
  });

  it('inline only for a stored raster type, and only when asked for', async () => {
    const w = await world();
    const image = await w.file('issue', w.owners.engIssue);
    const html = await w.file('issue', w.owners.engIssue, {
      fileName: 'x.png',
      contentType: 'application/octet-stream',
    });
    const svg = await w.file('issue', w.owners.engIssue, {
      fileName: 'logo.svg',
      contentType: 'image/svg+xml',
    });
    const disposition = async (id: string, inline: boolean) => {
      const result = await w.read('member', id, { inline });
      return new URL((result as { value: { url: string } }).value.url).searchParams.get(
        'disposition',
      );
    };
    expect(await disposition(image, true)).toBe('inline');
    expect(await disposition(image, false)).toBe('attachment');
    expect(await disposition(html, true)).toBe('attachment');
    expect(await disposition(svg, true)).toBe('attachment');
  });

  it('a file that is not here yet opens the copy at the source, for those who see the text, and only if the address passes the host check again', async () => {
    const w = await world();
    const pending = await w.file('issue', w.owners.engIssue, { status: 'pending' });
    const failed = await w.file('issue', w.owners.engIssue, {
      status: 'failed',
      errorCode: 'timeout',
    });
    for (const id of [pending, failed]) {
      const result = await w.read('member', id);
      expect(result).toMatchObject({ ok: true, value: { kind: 'source' } });
      expect((result as { value: { url: string } }).value.url).toMatch(
        /^https:\/\/uploads\.linear\.app\//,
      );
    }
    expect(w.storage.urlsMinted).toEqual([]);
    // Not the people who cannot see the text.
    const hidden = await w.file('issue', w.owners.opsIssue, { status: 'pending' });
    expect(await w.read('guest', hidden)).toMatchObject({ ok: false, status: 404 });
    // The host list of the run does not name the address any more: nothing is sent to it.
    const other = { ...LINEAR_HTTP, fileHosts: ['files.example.test'] };
    expect(await w.read('member', pending, {}, other)).toMatchObject({ ok: false, status: 404 });
  });

  it('a file kept from a text, or with no address at all, never redirects anywhere', async () => {
    const w = await world();
    const kept = await w.file('issue', w.owners.engIssue, {
      status: 'pending',
      sourceKey: `text:${'a'.repeat(64)}`,
    });
    expect(await w.read('member', kept)).toMatchObject({ ok: false, status: 404 });
  });

  it('a ready file with no storage configured is 503, after the access check', async () => {
    const w = await world();
    const id = await w.file('issue', w.owners.engIssue);
    const hidden = await w.file('issue', w.owners.opsIssue);
    const noStorage = (who: Who, fileId: string) =>
      readEmbeddedFile(w.db.orm, undefined, LINEAR_HTTP, w.actors[who], fileId, { inline: false });
    expect(await noStorage('member', id)).toMatchObject({ ok: false, status: 503 });
    expect(await noStorage('guest', hidden)).toMatchObject({ ok: false, status: 404 });
  });

  it('a storage that fails is 503 and says nothing of the key', async () => {
    const w = await world();
    const id = await w.file('issue', w.owners.engIssue);
    w.storage.faults.presign = true;
    const result = await w.read('member', id);
    expect(result).toMatchObject({ ok: false, status: 503, code: 'storage_unavailable' });
    expect(JSON.stringify(result)).not.toContain(w.ws);
  });
});
