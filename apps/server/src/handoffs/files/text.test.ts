import { describe, expect, it, vi } from 'vitest';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { sendHandoff } from '../send.ts';
import { cancelRow, clock, got, nextKey, releaseRow, T0 } from '../test-helpers.ts';
import { readyFile } from './test-helpers.ts';
import { HANDOFF_TEXT_MAX_BYTES, readHandoffText } from './text.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) console.warn('[handoffs/files/text.test] SKIPPED: DATABASE_URL is not set.');

const enc = (value: string) => new TextEncoder().encode(value);

describe.skipIf(!databaseUrl)('read a text file of a handoff', () => {
  const getDb = useSharedDatabase();

  /** A handoff from the owner to the member carrying one file with `bytes`, released unless told otherwise. */
  async function world(bytes: Uint8Array, opts: { release?: boolean; size?: number } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const storage = createFakeStorage();
    const parties = { db, f };
    const file = await readyFile(parties, storage, 'owner', {
      path: 'notes/readme.md',
      bytes,
      size: opts.size ?? bytes.length,
    });
    const sent = got(
      await sendHandoff(
        db.orm,
        await actorOf(db, f, 'owner'),
        { title: 'Text', body: '', recipientIds: [f.members.member.id], attachmentIds: [file.id] },
        { idempotencyKey: nextKey(), now: clock(T0) },
      ),
    ).value;
    if (opts.release !== false) await releaseRow(parties, sent.id);
    const read = async (name: Who) =>
      readHandoffText(db.orm, storage, await actorOf(db, f, name), file.id);
    return { db, f, storage, parties, sent, file, read };
  }

  it('a 200 KB text file is returned whole', async () => {
    const text = `${'é'.repeat(100)}\n${'x'.repeat(HANDOFF_TEXT_MAX_BYTES - 201)}`;
    expect(enc(text).length).toBe(HANDOFF_TEXT_MAX_BYTES);
    const w = await world(enc(text));
    expect(got(await w.read('member')).value).toEqual({ text, truncated: false });
    // The sender reads it too.
    expect(got(await w.read('owner')).value.text).toBe(text);
  });

  it('204801 bytes is 413 and the storage is not asked for the file', async () => {
    const w = await world(new Uint8Array(HANDOFF_TEXT_MAX_BYTES + 1).fill(97));
    const start = vi.spyOn(w.storage, 'readStart');
    expect(await w.read('member')).toMatchObject({
      ok: false,
      status: 413,
      code: 'file_too_large_to_read',
    });
    expect(start).not.toHaveBeenCalled();
  });

  it('a binary file is 415 not_text', async () => {
    const w = await world(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    expect(await w.read('member')).toMatchObject({ ok: false, status: 415, code: 'not_text' });
    // A NUL byte inside otherwise valid UTF-8 is binary too.
    const nul = await world(enc('hello\u0000world'));
    expect(await nul.read('member')).toMatchObject({ ok: false, status: 415, code: 'not_text' });
  });

  it('invalid UTF-8 is 415', async () => {
    const w = await world(new Uint8Array([0x68, 0x69, 0xc3, 0x28, 0xff, 0xfe]));
    expect(await w.read('member')).toMatchObject({ ok: false, status: 415, code: 'not_text' });
    const cut = await world(new Uint8Array([0x68, 0xc3]));
    expect(await cut.read('member')).toMatchObject({ ok: false, status: 415, code: 'not_text' });
  });

  it('markup is returned as plain data, never interpreted', async () => {
    const html = '<script>alert(1)</script><img src=x onerror=alert(1)>';
    const w = await world(enc(html));
    expect(got(await w.read('member')).value).toEqual({ text: html, truncated: false });
  });

  it('a stranger, an admin and an owner get 404', async () => {
    const w = await world(enc('private'));
    // The owner is the sender: a second workspace member who is not a party proves the owner role grants nothing.
    for (const name of ['admin', 'guest'] as const) {
      expect(await w.read(name)).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    }
    const other = await readyFile(w.parties, w.storage, 'admin', {
      path: 'a.txt',
      bytes: enc('x'),
    });
    const sent = got(
      await sendHandoff(
        w.db.orm,
        await actorOf(w.db, w.f, 'admin'),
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
    expect(
      await readHandoffText(w.db.orm, w.storage, await actorOf(w.db, w.f, 'owner'), other.id),
    ).toMatchObject({ ok: false, status: 404 });
    expect(
      await readHandoffText(w.db.orm, w.storage, await actorOf(w.db, w.f, 'owner'), 'not-a-uuid'),
    ).toMatchObject({ ok: false, status: 404 });
  });

  it('an unreleased or canceled handoff is 404 for the recipient', async () => {
    const early = await world(enc('soon'), { release: false });
    expect(await early.read('member')).toMatchObject({ ok: false, status: 404 });
    const w = await world(enc('gone'));
    got(await w.read('member'));
    await cancelRow(w.parties, w.sent.id);
    expect(await w.read('member')).toMatchObject({ ok: false, status: 404 });
  });

  it('a file that grew in storage beyond its declared size is cut at the limit, not read whole', async () => {
    const big = new Uint8Array(HANDOFF_TEXT_MAX_BYTES + 5000).fill(98);
    const w = await world(big, { size: 1000 });
    // A storage that ignores the range it was asked for.
    w.storage.readStart = async () => big;
    const result = got(await w.read('member'));
    expect(result.value.text.length).toBe(1000);
    expect(result.value.truncated).toBe(false);
  });

  it('it is a range read of at most the declared size, and never a download URL', async () => {
    const w = await world(enc('abc'));
    const start = vi.spyOn(w.storage, 'readStart');
    const sign = vi.spyOn(w.storage, 'presignDownload');
    got(await w.read('member'));
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[1]).toBe(3);
    expect(sign).not.toHaveBeenCalled();
  });

  it('a storage failure is 503 and reveals nothing about the object', async () => {
    const w = await world(enc('abc'));
    w.storage.faults.readStart = true;
    const result = await w.read('member');
    expect(result).toMatchObject({ ok: false, status: 503, code: 'storage_unavailable' });
    expect(JSON.stringify(result)).not.toContain('workspaces/');
  });
});
