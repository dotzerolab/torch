// The file operations of handoffs as one list, one test per line, at service level. The titles are the names of the
// operations other surfaces (a tool server, the web app) must offer too, so a later coverage test can find them here.
import { describe, expect, it } from 'vitest';
import { createFakeStorage } from '../files/fake-storage.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { getDownloadManifest, getHandoffFileUrl, listHandoffFiles } from './files/read.ts';
import { completeHandoffFile, initHandoffFile, removeStagedFile } from './files/service.ts';
import { readyFile } from './files/test-helpers.ts';
import { readHandoffText } from './files/text.ts';
import { sendHandoff } from './send.ts';
import { clock, got, nextKey, releaseRow, T0 } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) console.warn('[handoffs/parity-files.test] SKIPPED: DATABASE_URL is not set.');

describe.skipIf(!databaseUrl)('handoff file operations', () => {
  const getDb = useSharedDatabase();
  const limits = { maxFileBytes: 1000, maxTotalBytes: 10_000 };

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const storage = createFakeStorage();
    const who = (name: Who) => actorOf(db, f, name);
    return { db, f, storage, who, now: () => T0 };
  }

  it('handoff_attach_file: stage a file, finish the upload and send it with a handoff', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const started = got(
      await initHandoffFile(w.db.orm, w.storage, owner, { path: 'a/b.txt', size: 3 }, limits, {
        now: w.now,
      }),
    ).value;
    w.storage.put(
      started.upload.fields?.key ?? '',
      new Uint8Array([104, 105, 33]),
      'application/octet-stream',
    );
    got(await completeHandoffFile(w.db.orm, w.storage, owner, started.file.id, { now: w.now }));
    const sent = got(
      await sendHandoff(
        w.db.orm,
        owner,
        {
          title: 'With a file',
          body: '',
          recipientIds: [w.f.members.member.id],
          attachmentIds: [started.file.id],
        },
        { idempotencyKey: nextKey(), now: clock(T0) },
      ),
    ).value;
    expect(sent.attachments).toEqual([
      { id: started.file.id, path: 'a/b.txt', size: 3, contentType: 'application/octet-stream' },
    ]);
    // A staged file nobody attached can be dropped again.
    const spare = got(
      await initHandoffFile(w.db.orm, w.storage, owner, { path: 'spare', size: 1 }, limits, {
        now: w.now,
      }),
    ).value;
    got(await removeStagedFile(w.db.orm, w.storage, owner, spare.file.id, { now: w.now }));
  });

  async function released() {
    const w = await world();
    const staged = await readyFile(w, w.storage, 'owner', {
      path: 'doc/readme.txt',
      bytes: new TextEncoder().encode('Read me, please.'),
    });
    const sent = got(
      await sendHandoff(
        w.db.orm,
        await w.who('owner'),
        {
          title: 'Docs',
          body: '',
          recipientIds: [w.f.members.member.id],
          attachmentIds: [staged.id],
        },
        { idempotencyKey: nextKey(), now: clock(T0) },
      ),
    ).value;
    await releaseRow(w, sent.id);
    return { w, sent, fileId: staged.id };
  }

  it('handoff_list_files: the files of a handoff with path and size', async () => {
    const { w, sent } = await released();
    const list = got(await listHandoffFiles(w.db.orm, await w.who('member'), sent.id)).value;
    expect(list).toEqual([
      {
        id: expect.any(String),
        path: 'doc/readme.txt',
        size: 16,
        contentType: 'application/octet-stream',
      },
    ]);
  });

  it('handoff_download_file: a signed link of ten minutes, and a manifest for all files', async () => {
    const { w, sent, fileId } = await released();
    const member = await w.who('member');
    const one = got(
      await getHandoffFileUrl(w.db.orm, w.storage, member, fileId, { now: w.now }),
    ).value;
    expect(one.url).toContain('disposition=attachment');
    const all = got(
      await getDownloadManifest(w.db.orm, w.storage, member, sent.id, { now: w.now }),
    ).value;
    expect(all.files.map((x) => x.path)).toEqual(['doc/readme.txt']);
    expect(all.totalBytes).toBe(16);
  });

  it('handoff_read_file: a text attachment up to 200 KB', async () => {
    const { w, fileId } = await released();
    const read = got(await readHandoffText(w.db.orm, w.storage, await w.who('member'), fileId));
    expect(read.value).toEqual({ text: 'Read me, please.', truncated: false });
  });
});
