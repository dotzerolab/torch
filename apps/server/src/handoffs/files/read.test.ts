import { handoffAttachment, handoffRecipient, member } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { sendHandoff, undoSend } from '../send.ts';
import { cancelHandoff } from '../status.ts';
import { at, cancelRow, clock, got, nextKey, releaseRow, T0 } from '../test-helpers.ts';
import { getDownloadManifest, getHandoffFileUrl, listHandoffFiles } from './read.ts';
import { readyFile } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) console.warn('[handoffs/files/read.test] SKIPPED: DATABASE_URL is not set.');

describe.skipIf(!databaseUrl)('read the files of a handoff', () => {
  const getDb = useSharedDatabase();

  /** A handoff from the owner to the member with two files, released at T0+60. */
  async function world(opts: { release?: boolean } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const storage = createFakeStorage();
    const parties = { db, f };
    const one = await readyFile(parties, storage, 'owner', { path: 'src/b.txt', size: 30 });
    const two = await readyFile(parties, storage, 'owner', { path: 'src/a.txt', size: 12 });
    const sent = got(
      await sendHandoff(
        db.orm,
        await actorOf(db, f, 'owner'),
        {
          title: 'Files',
          body: '',
          recipientIds: [f.members.member.id],
          attachmentIds: [one.id, two.id],
        },
        { idempotencyKey: nextKey(), now: clock(T0) },
      ),
    ).value;
    if (opts.release !== false) await releaseRow(parties, sent.id);
    const who = (name: Who) => actorOf(db, f, name);
    return { db, f, storage, parties, sent, one, two, who, now: () => at(100) };
  }
  type World = Awaited<ReturnType<typeof world>>;
  const url = async (w: World, name: Who, fileId: string) =>
    getHandoffFileUrl(w.db.orm, w.storage, await w.who(name), fileId, { now: w.now });
  const manifest = async (w: World, name: Who) =>
    getDownloadManifest(w.db.orm, w.storage, await w.who(name), w.sent.id, { now: w.now });
  const filesOf = (w: World) =>
    w.db.orm
      .select()
      .from(handoffAttachment)
      .where(eq(handoffAttachment.workspaceId, w.f.workspaceId));
  const recipientStatus = async (w: World) => {
    const [row] = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.handoffId, w.sent.id));
    return row?.status;
  };

  it('a party reads the list: the recipient once released, the sender at every stage', async () => {
    const early = await world({ release: false });
    expect(
      await listHandoffFiles(early.db.orm, await early.who('member'), early.sent.id),
    ).toMatchObject({
      ok: false,
      status: 404,
    });
    const sender = got(
      await listHandoffFiles(early.db.orm, await early.who('owner'), early.sent.id),
    );
    expect(sender.value.map((x) => x.path)).toEqual(['src/a.txt', 'src/b.txt']);

    const w = await world();
    const recipient = got(await listHandoffFiles(w.db.orm, await w.who('member'), w.sent.id));
    expect(recipient.value).toEqual(w.sent.attachments);
    for (const name of ['admin', 'guest'] as const) {
      expect(await listHandoffFiles(w.db.orm, await w.who(name), w.sent.id)).toMatchObject({
        ok: false,
        status: 404,
      });
    }
  });

  it('the URL expires in 600 s and carries attachment disposition and a fixed type', async () => {
    const w = await world();
    const got1 = got(await url(w, 'member', w.one.id));

    expect(got1.value.expiresAt).toBe(new Date(w.now().getTime() + 600_000).toISOString());
    const minted = new URL(w.storage.urlsMinted.at(-1) ?? '');
    expect(minted.searchParams.get('expires')).toBe('600');
    expect(minted.searchParams.get('disposition')).toBe('attachment');
    expect(minted.searchParams.get('type')).toBe('application/octet-stream');
    expect(minted.searchParams.get('name')).toBe('b.txt');
    // The sender reads their own files too.
    got(await url(w, 'owner', w.two.id));
  });

  it('the recipient of an unreleased handoff cannot get a URL; nor can the sender before release', async () => {
    const w = await world({ release: false });
    expect(await url(w, 'member', w.one.id)).toMatchObject({ ok: false, status: 404 });
    expect(await manifest(w, 'member')).toMatchObject({ ok: false, status: 404 });
    expect(await url(w, 'owner', w.one.id)).toMatchObject({ ok: false, status: 404 });
    expect(w.storage.urlsMinted).toEqual([]);
  });

  it('a stranger, an admin and an owner who is not a party get 404 on a file URL and on the manifest', async () => {
    const w = await world();
    // The handoff is from the owner: the owner is the sender, so the strangers are the admin and the guest, and a
    // second handoff proves that an owner who is not a party gets the same.
    const other = await readyFile(w.parties, w.storage, 'admin', { path: 'adm.txt' });
    const sent = got(
      await sendHandoff(
        w.db.orm,
        await w.who('admin'),
        {
          title: 'Private',
          body: '',
          recipientIds: [w.f.members.member.id],
          attachmentIds: [other.id],
        },
        { idempotencyKey: nextKey(), now: clock(T0) },
      ),
    ).value;
    await releaseRow(w.parties, sent.id);
    const probe = async (name: Who) => [
      await getHandoffFileUrl(w.db.orm, w.storage, await w.who(name), other.id, { now: w.now }),
      await getDownloadManifest(w.db.orm, w.storage, await w.who(name), sent.id, { now: w.now }),
      await listHandoffFiles(w.db.orm, await w.who(name), sent.id),
    ];
    for (const name of ['owner', 'guest'] as const) {
      for (const result of await probe(name)) {
        expect(result).toMatchObject({ ok: false, status: 404, code: 'not_found' });
      }
    }
    for (const result of await probe('admin')) expect(result.ok).toBe(true);
    // Not a uuid, and an id that does not exist, answer the same.
    expect(await url(w, 'owner', 'nope')).toMatchObject({ ok: false, status: 404 });
    expect(await url(w, 'member', crypto.randomUUID())).toMatchObject({ ok: false, status: 404 });
    // Only the sender's own two calls minted a URL.
    expect(w.storage.urlsMinted).toHaveLength(2);
  });

  it('a canceled handoff gives no URL to anybody', async () => {
    const w = await world();
    await cancelRow(w.parties, w.sent.id);
    for (const name of ['member', 'owner'] as const) {
      expect(await url(w, name, w.one.id)).toMatchObject({ ok: false, status: 404 });
      expect(await manifest(w, name)).toMatchObject({ ok: false, status: 404 });
    }
  });

  it('a deactivated person gets nothing', async () => {
    const w = await world();
    const actor = await w.who('member');
    await w.db.orm
      .update(member)
      .set({ deactivatedAt: new Date() })
      .where(eq(member.id, w.f.members.member.id));
    expect(await getHandoffFileUrl(w.db.orm, w.storage, actor, w.one.id)).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it('the DTO never contains the storage key', async () => {
    const w = await world();
    const text = JSON.stringify(w.sent);
    expect(text).not.toContain(w.one.key);
    expect(text).not.toContain('workspaces/');
    expect(text).not.toContain('storage_key');
    expect(text).not.toContain('storageKey');
    // A signed URL names the object by definition; the other fields of a manifest do not.
    const { files } = got(await manifest(w, 'member')).value;
    expect(files.map(({ url: _url, ...rest }) => rest)).toEqual(
      w.sent.attachments.map(({ id, path, size }) => ({ id, path, size })),
    );
  });

  it('the manifest lists one URL per file with the total and marks the handoff downloaded', async () => {
    const w = await world();
    expect(await recipientStatus(w)).toBe('new');

    const done = got(await manifest(w, 'member')).value;

    expect(done.totalBytes).toBe(42);
    expect(done.files.map((x) => [x.path, x.size])).toEqual([
      ['src/a.txt', 12],
      ['src/b.txt', 30],
    ]);
    expect(done.files.every((x) => x.url.startsWith('https://'))).toBe(true);
    expect(
      new Set(w.storage.urlsMinted.map((u) => new URL(u).searchParams.get('expires'))),
    ).toEqual(new Set(['600']));
    expect(await recipientStatus(w)).toBe('downloaded');
    // A second manifest changes nothing more.
    got(await manifest(w, 'member'));
    expect(await recipientStatus(w)).toBe('downloaded');
  });

  it("the sender's manifest leaves every recipient as they were", async () => {
    const w = await world();
    got(await manifest(w, 'owner'));
    expect(await recipientStatus(w)).toBe('new');
  });

  it('a storage outage answers 503 and does not mark a take', async () => {
    const w = await world();
    w.storage.faults.presign = true;
    expect(await manifest(w, 'member')).toMatchObject({
      ok: false,
      status: 503,
      code: 'storage_unavailable',
    });
    expect(await url(w, 'member', w.one.id)).toMatchObject({ ok: false, status: 503 });
    expect(await recipientStatus(w)).toBe('new');
  });

  it('canceling a handoff removes its objects after the commit', async () => {
    const w = await world();
    got(
      await cancelHandoff(w.db.orm, await w.who('owner'), w.sent.id, {
        now: w.now,
        storage: w.storage,
      }),
    );
    expect(w.storage.keys()).toEqual([]);
    expect(await filesOf(w)).toEqual([]);
  });

  it('a storage failure at cancel leaves detached queued rows for the cleanup job', async () => {
    const w = await world();
    w.storage.faults.remove = true;

    got(
      await cancelHandoff(w.db.orm, await w.who('owner'), w.sent.id, {
        now: w.now,
        storage: w.storage,
      }),
    );

    const rows = await filesOf(w);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.handoffId === null && r.status === 'pending')).toBe(true);
    expect(rows.every((r) => r.createdAt.getTime() === 0)).toBe(true);
    expect(w.storage.keys()).toHaveLength(2);
    // The canceled handoff lists no file to anybody.
    expect(await url(w, 'member', w.one.id)).toMatchObject({ ok: false, status: 404 });
  });

  it('taking a send back removes its objects and its rows', async () => {
    const w = await world({ release: false });
    got(
      await undoSend(w.db.orm, await w.who('owner'), w.sent.id, {
        now: () => at(10),
        storage: w.storage,
      }),
    );
    expect(w.storage.keys()).toEqual([]);
    expect(await filesOf(w)).toEqual([]);
  });

  it('a storage failure at undo leaves queued rows, not objects without rows', async () => {
    const w = await world({ release: false });
    w.storage.faults.remove = true;
    got(
      await undoSend(w.db.orm, await w.who('owner'), w.sent.id, {
        now: () => at(10),
        storage: w.storage,
      }),
    );
    const rows = await filesOf(w);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.handoffId === null && r.createdAt.getTime() === 0)).toBe(true);
  });
});
