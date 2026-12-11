import {
  type HandoffAttachmentRow,
  handoff,
  handoffAttachment,
  member,
} from '@torch/shared/db/schema';
import { MAX_FILES_PER_HANDOFF } from '@torch/shared/mutations/handoff-file';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../../db.ts';
import { createFakeStorage, type FakeStorage } from '../../files/fake-storage.ts';
import { handoffFinalKeyOf, stagingKeyOf } from '../../files/keys.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { got, T0 } from '../test-helpers.ts';
import type { HandoffLimits } from './limits.ts';
import {
  completeHandoffFile,
  type HandoffFileDto,
  initHandoffFile,
  removeStagedFile,
} from './service.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[handoffs/files/service.test] SKIPPED: DATABASE_URL is not set.');
}

const OCTET = 'application/octet-stream';
const LIMITS: HandoffLimits = { maxFileBytes: 1000, maxTotalBytes: 3000 };
const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

describe.skipIf(!databaseUrl)('handoff files: start and finish an upload', () => {
  const getDb = useSharedDatabase();

  async function world(limits: HandoffLimits = LIMITS) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const storage = createFakeStorage();
    const who = (name: Who) => actorOf(db, f, name);
    return { db, f, storage, limits, who, now: () => T0 };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const init = async (
    w: World,
    name: Who,
    input: { path?: string; size?: number; contentTypeHint?: string } = {},
    storage: FakeStorage = w.storage,
    limits: HandoffLimits = w.limits,
  ) =>
    initHandoffFile(
      w.db.orm,
      storage,
      await w.who(name),
      { path: 'docs/a.txt', size: 100, ...input },
      limits,
      { now: w.now },
    );

  const rowOf = async (db: Db, id: string): Promise<HandoffAttachmentRow | undefined> => {
    const [row] = await db.orm.select().from(handoffAttachment).where(eq(handoffAttachment.id, id));
    return row;
  };

  /** Starts an upload and puts the bytes where the browser would. */
  async function staged(
    w: World,
    name: Who = 'member',
    over: { path?: string; size?: number } = {},
    objectBytes?: Uint8Array,
  ) {
    const started = got(await init(w, name, over));
    const id = started.value.file.id;
    const key = started.value.upload.fields?.key ?? '';
    w.storage.put(key, objectBytes ?? bytes(over.size ?? 100), OCTET);
    return { id, key, finalKey: handoffFinalKeyOf(w.f.workspaceId, id), started: started.value };
  }

  /** Every storage call asserts that no connection of the database sits inside an open transaction. */
  function guarded(w: World) {
    const storage = createFakeStorage();
    const violations: string[] = [];
    const methods = [
      'presignUpload',
      'presignDownload',
      'head',
      'readStart',
      'copy',
      'remove',
    ] as const;
    for (const name of methods) {
      const original = storage[name].bind(storage) as (...args: unknown[]) => Promise<unknown>;
      (storage as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        const { rows } = await w.db.pool.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and state like 'idle in transaction%'`,
        );
        if ((rows[0]?.n ?? 0) > 0) violations.push(name);
        return original(...args);
      };
    }
    return { storage, violations };
  }

  describe('init', () => {
    it('init presigns a staging key, the fixed octet-stream type and the exact size bound', async () => {
      const w = await world();
      const presign = vi.spyOn(w.storage, 'presignUpload');

      const started = got(await init(w, 'member', { path: 'docs/a.txt', size: 321 }));

      const { file, upload } = started.value;
      expect(file).toEqual({ id: file.id, path: 'docs/a.txt', size: 321, contentType: OCTET });
      expect(upload.method).toBe('POST');
      expect(upload.fields).toMatchObject({
        key: stagingKeyOf(w.f.workspaceId, file.id),
        'Content-Type': OCTET,
        'x-size-limit': '321',
      });
      expect(presign).toHaveBeenCalledWith({
        key: stagingKeyOf(w.f.workspaceId, file.id),
        contentType: OCTET,
        size: 321,
        expiresInSeconds: 900,
      });
      const row = await rowOf(w.db, file.id);
      expect(row).toMatchObject({
        status: 'pending',
        handoffId: null,
        uploaderId: w.f.members.member.id,
        sizeBytes: 321,
        pathKey: 'docs/a.txt',
        readyAt: null,
      });
      // The final key differs from the key the browser may write.
      expect(row?.storageKey).toBe(handoffFinalKeyOf(w.f.workspaceId, file.id));
      expect(row?.storageKey).not.toBe(stagingKeyOf(w.f.workspaceId, file.id));
    });

    it('init refuses ../x, a size over the per-file limit, a total over the per-person staging total, the 51st open upload', async () => {
      const w = await world();
      const bad = await init(w, 'member', { path: '../x' });
      expect(bad).toMatchObject({ ok: false, status: 400, code: 'invalid_input' });
      expect(JSON.stringify(bad)).not.toContain('..');
      expect(await init(w, 'member', { size: 1001 })).toMatchObject({
        ok: false,
        status: 413,
        code: 'file_too_large',
        details: { maxBytes: 1000 },
      });
      expect(await init(w, 'member', { size: 0 })).toMatchObject({ ok: false, status: 400 });
      expect(await init(w, 'member', { size: 5_368_709_121 })).toMatchObject({
        ok: false,
        status: 413,
      });

      // 3 x 1000 fills the total of 3000; one more byte is over.
      for (let i = 0; i < 3; i++) got(await init(w, 'admin', { path: `f${i}`, size: 1000 }));
      expect(await init(w, 'admin', { path: 'f3', size: 1 })).toMatchObject({
        ok: false,
        status: 413,
        code: 'file_too_large',
        details: { maxBytes: 3000 },
      });
      // The total is per person.
      got(await init(w, 'owner', { path: 'x', size: 1000 }));

      const big = await world({ maxFileBytes: 1000, maxTotalBytes: 1_000_000 });
      for (let i = 0; i < 50; i++) got(await init(big, 'member', { path: `p${i}`, size: 1 }));
      expect(await init(big, 'member', { path: 'p50', size: 1 })).toMatchObject({
        ok: false,
        status: 429,
        code: 'rate_limited',
      });
      got(await init(big, 'guest', { path: 'other', size: 1 }));
    });

    it('init refuses the 1001st staged file of a person', async () => {
      const w = await world({ maxFileBytes: 1000, maxTotalBytes: 5_000_000_000 });
      await w.db.orm.insert(handoffAttachment).values(
        Array.from({ length: MAX_FILES_PER_HANDOFF }, (_, i) => ({
          workspaceId: w.f.workspaceId,
          uploaderId: w.f.members.member.id,
          path: `f${i}`,
          pathKey: `f${i}`,
          sizeBytes: 1,
          storageKey: `k/${crypto.randomUUID()}`,
          status: 'ready' as const,
          readyAt: new Date(),
        })),
      );
      expect(await init(w, 'member', { path: 'one-more' })).toMatchObject({
        ok: false,
        status: 409,
        code: 'too_many_attachments',
      });
    });

    it("the client's content type is ignored (a text/html hint is stored as octet-stream)", async () => {
      const w = await world();
      const started = got(await init(w, 'member', { contentTypeHint: 'text/html' }));
      expect(started.value.file.contentType).toBe(OCTET);
      expect(started.value.upload.fields?.['Content-Type']).toBe(OCTET);
      expect((await rowOf(w.db, started.value.file.id))?.contentType).toBe(OCTET);
    });

    it('a guest can start an upload; a deactivated person cannot', async () => {
      const w = await world();
      got(await init(w, 'guest'));
      const actor = await w.who('member');
      await w.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, w.f.members.member.id));
      const refused = await initHandoffFile(
        w.db.orm,
        w.storage,
        actor,
        { path: 'a', size: 1 },
        LIMITS,
      );
      expect(refused).toMatchObject({ ok: false, status: 401 });
    });

    it('two parallel inits cannot both take the last room of the staging total', async () => {
      const w = await world({ maxFileBytes: 1000, maxTotalBytes: 1000 });
      const results = await Promise.all([
        init(w, 'member', { path: 'a', size: 600 }),
        init(w, 'member', { path: 'b', size: 600 }),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toHaveLength(1);
    });

    it('a failed presign leaves no row and answers 503', async () => {
      const w = await world();
      w.storage.faults.presign = true;
      expect(await init(w, 'member')).toMatchObject({
        ok: false,
        status: 503,
        code: 'storage_unavailable',
      });
      expect(
        await w.db.orm
          .select()
          .from(handoffAttachment)
          .where(eq(handoffAttachment.workspaceId, w.f.workspaceId)),
      ).toEqual([]);
    });
  });

  describe('complete', () => {
    const complete = async (w: World, name: Who, id: string, storage: FakeStorage = w.storage) =>
      completeHandoffFile(w.db.orm, storage, await w.who(name), id, { now: w.now });

    it('complete copies the staged object to its own key and the browser can no longer change the published one', async () => {
      const w = await world();
      const { id, key } = await staged(w, 'member', { size: 100 }, bytes(100, 1));

      const done = got(await complete(w, 'member', id));

      expect(done.value).toEqual({ id, path: 'docs/a.txt', size: 100, contentType: OCTET });
      const row = await rowOf(w.db, id);
      expect(row?.status).toBe('ready');
      expect(row?.readyAt).toBeInstanceOf(Date);
      const published = row?.storageKey ?? '';
      expect(published.startsWith(`workspaces/${w.f.workspaceId}/handoffs/${id}/`)).toBe(true);
      expect(await w.storage.readStart(published, 100)).toEqual(bytes(100, 1));
      // The staged object is gone, and a late write to the staging key (the policy is still valid) changes nothing.
      expect(w.storage.keys()).not.toContain(key);
      w.storage.put(key, bytes(100, 9), OCTET);
      expect(await w.storage.readStart(published, 100)).toEqual(bytes(100, 1));
      expect(w.storage.keys().filter((k) => k.includes(`handoffs/${id}`))).toEqual([published]);
    });

    it("the published key is never the staging key and never another attempt's key", async () => {
      const w = await world();
      const a = await staged(w, 'member', { path: 'a' });
      const b = await staged(w, 'member', { path: 'b' });
      got(await complete(w, 'member', a.id));
      got(await complete(w, 'member', b.id));
      const [rowA, rowB] = [await rowOf(w.db, a.id), await rowOf(w.db, b.id)];
      expect(rowA?.storageKey).not.toBe(a.key);
      expect(rowA?.storageKey.startsWith('uploads/')).toBe(false);
      expect(rowA?.storageKey).not.toBe(rowB?.storageKey);
      expect(rowA?.storageKey).not.toBe(handoffFinalKeyOf(w.f.workspaceId, a.id));
      // Another complete of the same file (a retry) does not move the pointer.
      got(await complete(w, 'member', a.id));
      expect((await rowOf(w.db, a.id))?.storageKey).toBe(rowA?.storageKey);
    });

    /** A storage whose first copy waits until `release` is called, so a second complete can run meanwhile. */
    function slowFirstCopy(w: World) {
      const storage = createFakeStorage();
      const original = storage.copy.bind(storage);
      let held: (() => void) | undefined;
      let calls = 0;
      const heldCopy = new Promise<void>((resolve) => {
        held = resolve;
      });
      let entered: (() => void) | undefined;
      const firstEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      storage.copy = async (from, to) => {
        calls += 1;
        if (calls === 1) {
          entered?.();
          // The bytes are taken now, the key is written after the second attempt finished: attempt B overtakes A.
          await heldCopy;
        }
        return original(from, to);
      };
      return { storage, release: () => held?.(), firstEntered, w };
    }

    it('two concurrent completes with a re-upload in between: the published object is the one verified first and stays identical', async () => {
      const w = await world();
      const slow = slowFirstCopy(w);
      const started = got(await init(w, 'member'));
      const id = started.value.file.id;
      const key = started.value.upload.fields?.key ?? '';
      slow.storage.put(key, bytes(100, 1), OCTET);
      const actor = await w.who('member');

      // A is held at its copy; B runs to the end and publishes.
      const a = completeHandoffFile(w.db.orm, slow.storage, actor, id, { now: w.now });
      await slow.firstEntered;
      got(await completeHandoffFile(w.db.orm, slow.storage, actor, id, { now: w.now }));
      const published = (await rowOf(w.db, id))?.storageKey ?? '';
      expect(await slow.storage.readStart(published, 100)).toEqual(bytes(100, 1));

      // The browser sends the staging key again (same size, other bytes) and A's held copy then runs.
      slow.storage.put(key, bytes(100, 9), OCTET);
      slow.release();
      const second = got(await a);

      expect(second.value.id).toBe(id);
      const row = await rowOf(w.db, id);
      expect(row?.storageKey).toBe(published);
      expect(await slow.storage.readStart(published, 100)).toEqual(bytes(100, 1));
      // Only the published object is left for the file: A removed its own copy.
      expect(slow.storage.keys().filter((k) => k.includes(`handoffs/${id}`))).toEqual([published]);
    });

    it('a rejected concurrent complete leaves a ready row and its object untouched', async () => {
      const w = await world();
      const slow = slowFirstCopy(w);
      const started = got(await init(w, 'member'));
      const id = started.value.file.id;
      const key = started.value.upload.fields?.key ?? '';
      slow.storage.put(key, bytes(100, 1), OCTET);
      const actor = await w.who('member');

      const a = completeHandoffFile(w.db.orm, slow.storage, actor, id, { now: w.now });
      await slow.firstEntered;
      got(await completeHandoffFile(w.db.orm, slow.storage, actor, id, { now: w.now }));
      const before = await rowOf(w.db, id);
      const published = before?.storageKey ?? '';

      // The re-upload has another size: A's copy fails the check, but the row is ready and must stay so.
      slow.storage.put(key, bytes(40, 9), OCTET);
      slow.release();
      const second = await a;

      expect(second.ok).toBe(true);
      const after = await rowOf(w.db, id);
      expect(after).toMatchObject({ status: 'ready', storageKey: published });
      expect(after?.readyAt).toEqual(before?.readyAt);
      expect(await slow.storage.readStart(published, 100)).toEqual(bytes(100, 1));
      expect(slow.storage.keys().filter((k) => k.includes(`handoffs/${id}`))).toEqual([published]);
    });

    it.each([
      ['larger', 101],
      ['smaller', 99],
    ])(
      'complete with a %s object than declared is file_rejected and removes both objects and the row',
      async (_n, actual) => {
        const w = await world();
        const { id, key } = await staged(w, 'member', { size: 100 }, bytes(actual));

        const refused = await complete(w, 'member', id);

        expect(refused).toMatchObject({ ok: false, status: 422, code: 'file_rejected' });
        expect(await rowOf(w.db, id)).toBeUndefined();
        expect(w.storage.keys()).not.toContain(key);
        expect(w.storage.keys().filter((k) => k.includes(`handoffs/${id}`))).toEqual([]);
      },
    );

    it('an object stored under another type is rejected too', async () => {
      const w = await world();
      const started = got(await init(w, 'member'));
      const key = started.value.upload.fields?.key ?? '';
      w.storage.put(key, bytes(100), 'text/html');
      const refused = await complete(w, 'member', started.value.file.id);
      expect(refused).toMatchObject({ ok: false, status: 422, code: 'file_rejected' });
      expect(await rowOf(w.db, started.value.file.id)).toBeUndefined();
    });

    it('complete by another member is 404', async () => {
      const w = await world();
      const { id } = await staged(w, 'member');
      for (const other of ['admin', 'owner', 'guest'] as const) {
        expect(await complete(w, other, id)).toMatchObject({
          ok: false,
          status: 404,
          code: 'not_found',
        });
      }
      expect((await rowOf(w.db, id))?.status).toBe('pending');
      expect(await complete(w, 'member', 'not-a-uuid')).toMatchObject({ ok: false, status: 404 });
    });

    it('complete twice is a no-op', async () => {
      const w = await world();
      const { id } = await staged(w);
      const first = got(await complete(w, 'member', id));
      const readyAt = (await rowOf(w.db, id))?.readyAt;
      const copy = vi.spyOn(w.storage, 'copy');

      const second = got(await complete(w, 'member', id));

      expect(second.value).toEqual(first.value);
      expect((await rowOf(w.db, id))?.readyAt).toEqual(readyAt);
      expect(copy).not.toHaveBeenCalled();
    });

    it('a missing object keeps the row pending and complete can be retried after the upload', async () => {
      const w = await world();
      const started = got(await init(w, 'member'));
      const id = started.value.file.id;

      expect(await complete(w, 'member', id)).toMatchObject({
        ok: false,
        status: 422,
        code: 'file_rejected',
      });
      expect((await rowOf(w.db, id))?.status).toBe('pending');

      w.storage.put(started.value.upload.fields?.key ?? '', bytes(100), OCTET);
      got(await complete(w, 'member', id));
      expect((await rowOf(w.db, id))?.status).toBe('ready');
    });

    it('a storage outage during complete answers 503 and keeps the row', async () => {
      const w = await world();
      const { id } = await staged(w);
      w.storage.faults.copy = true;
      expect(await complete(w, 'member', id)).toMatchObject({
        ok: false,
        status: 503,
        code: 'storage_unavailable',
      });
      expect((await rowOf(w.db, id))?.status).toBe('pending');
    });

    it('storage is never called inside a transaction', async () => {
      const w = await world();
      const { storage, violations } = guarded(w);
      const w2 = { ...w, storage };
      const started = got(await init(w2, 'member'));
      storage.put(started.value.upload.fields?.key ?? '', bytes(100), OCTET);
      got(await complete(w2, 'member', started.value.file.id));
      const rejected = got(await init(w2, 'member', { path: 'bad' }));
      storage.put(rejected.value.upload.fields?.key ?? '', bytes(50), OCTET);
      await complete(w2, 'member', rejected.value.file.id);
      const removable = got(await init(w2, 'member', { path: 'rm' }));
      got(
        await removeStagedFile(w.db.orm, storage, await w.who('member'), removable.value.file.id, {
          now: w.now,
        }),
      );
      expect(violations).toEqual([]);
    });
  });

  describe('the transaction probe and the 24-hour rule', () => {
    it('the probe used above does see a storage call made inside a transaction', async () => {
      const w = await world();
      const { storage, violations } = guarded(w);
      await w.db.orm.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        await storage.head('anything');
      });
      expect(violations).toEqual(['head']);
    });

    it('an upload pending for over 24 hours cannot be completed or removed, and counts for no limit', async () => {
      const w = await world({ maxFileBytes: 1000, maxTotalBytes: 1000 });
      const { id } = await staged(w, 'member', { size: 1000 });
      const later = () => new Date(T0.getTime() + 25 * 3600 * 1000);
      const actor = await w.who('member');
      expect(
        await completeHandoffFile(w.db.orm, w.storage, actor, id, { now: later }),
      ).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await removeStagedFile(w.db.orm, w.storage, actor, id, { now: later })).toMatchObject({
        ok: false,
        status: 404,
      });
      // The stale row no longer takes room from the total.
      got(
        await initHandoffFile(w.db.orm, w.storage, actor, { path: 'fresh', size: 1000 }, w.limits, {
          now: later,
        }),
      );
    });
  });

  describe('remove a staged file', () => {
    it('the uploader removes a staged file with its objects; nobody else can', async () => {
      const w = await world();
      const { id, key } = await staged(w);
      got(
        await completeHandoffFile(w.db.orm, w.storage, await w.who('member'), id, { now: w.now }),
      );
      // A late write to the staging key (the policy is still valid) is a staged object too.
      w.storage.put(key, bytes(100), OCTET);
      const published = (await rowOf(w.db, id))?.storageKey ?? '';
      expect(w.storage.keys()).toContain(published);
      const remove = async (name: Who) =>
        removeStagedFile(w.db.orm, w.storage, await w.who(name), id, { now: w.now });

      expect(await remove('admin')).toMatchObject({ ok: false, status: 404 });
      expect(await rowOf(w.db, id)).toBeDefined();

      got(await remove('member'));
      expect(await rowOf(w.db, id)).toBeUndefined();
      expect(w.storage.keys()).not.toContain(key);
      expect(w.storage.keys()).not.toContain(published);
      expect(await remove('member')).toMatchObject({ ok: false, status: 404 });
    });

    it('a file that belongs to a handoff cannot be removed this way', async () => {
      const w = await world();
      const { id } = await staged(w);
      const [h] = await w.db.orm
        .insert(handoff)
        .values({
          workspaceId: w.f.workspaceId,
          number: 1,
          senderId: w.f.members.member.id,
          title: 't',
          body: '',
          releaseAt: new Date(Date.now() + 60_000),
        })
        .returning();
      await w.db.orm
        .update(handoffAttachment)
        .set({ handoffId: h?.id ?? '', status: 'ready', readyAt: new Date() })
        .where(and(eq(handoffAttachment.id, id)));
      expect(
        await removeStagedFile(w.db.orm, w.storage, await w.who('member'), id, { now: w.now }),
      ).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await rowOf(w.db, id)).toBeDefined();
    });

    it('a storage failure leaves a queued row for the cleanup job', async () => {
      const w = await world();
      const { id } = await staged(w);
      w.storage.faults.remove = true;
      got(await removeStagedFile(w.db.orm, w.storage, await w.who('member'), id, { now: w.now }));
      const row = await rowOf(w.db, id);
      expect(row?.status).toBe('pending');
      expect(row?.createdAt.getTime()).toBe(0);
    });
  });

  it('no log line or error carries a key, a URL or a path', async () => {
    const w = await world();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const secret = 'confidential/plans/q4.txt';
    const outputs: unknown[] = [];
    try {
      const { id } = await staged(w, 'member', { path: secret, size: 100 }, bytes(5));
      outputs.push(await init(w, 'member', { path: `../${secret}` }));
      outputs.push(
        await completeHandoffFile(w.db.orm, w.storage, await w.who('member'), id, { now: w.now }),
      );
      const again = await staged(w, 'member', { path: 'second/file.txt' });
      w.storage.faults.copy = true;
      outputs.push(
        await completeHandoffFile(w.db.orm, w.storage, await w.who('member'), again.id, {
          now: w.now,
        }),
      );
      w.storage.faults.copy = false;
      w.storage.faults.remove = true;
      outputs.push(
        await removeStagedFile(w.db.orm, w.storage, await w.who('member'), again.id, {
          now: w.now,
        }),
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const logged = spies.flatMap((spy) => spy.mock.calls.flat()).join(' ');
    const refusals = JSON.stringify(outputs);
    for (const text of [logged, refusals]) {
      expect(text).not.toContain('uploads/');
      expect(text).not.toContain('workspaces/');
      expect(text).not.toContain('storage.example.test');
      expect(text).not.toContain('confidential');
    }
  });
});

export type { HandoffFileDto };
