// The upload boundary against the real storage service (the dev compose one): the presigned POST accepts the declared
// size and nothing larger, the stored type is the fixed one, and complete publishes a copy. Skipped loudly without
// S3_ENDPOINT.
import { handoffAttachment } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { readStorageConfig } from '../../files/config.ts';
import { stagingKeyOf } from '../../files/keys.ts';
import { createS3Storage, ensureBucket, type UploadRequest } from '../../files/storage.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { actorOf } from '../../test/issue-helpers.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { got } from '../test-helpers.ts';
import { completeHandoffFile, initHandoffFile } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;
const config = process.env.S3_ENDPOINT ? readStorageConfig(process.env) : null;
if (!config) {
  console.warn('[handoffs/files/service.s3.test] SKIPPED: S3_ENDPOINT is not set.');
}

async function post(upload: UploadRequest, body: Uint8Array): Promise<number> {
  const form = new FormData();
  for (const [name, value] of Object.entries(upload.fields ?? {})) form.append(name, value);
  form.append('file', new Blob([Uint8Array.from(body)]));
  const res = await fetch(upload.url, { method: 'POST', body: form });
  await res.arrayBuffer();
  return res.status;
}

describe.skipIf(!config || !databaseUrl)('handoff files against the real storage', () => {
  const getDb = useSharedDatabase();
  const limits = { maxFileBytes: 10_000, maxTotalBytes: 100_000 };

  async function world() {
    if (!config) throw new Error('no storage');
    await ensureBucket(config);
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f, storage: createS3Storage(config), actor: await actorOf(db, f, 'member') };
  }
  const start = async (w: Awaited<ReturnType<typeof world>>, size: number) =>
    got(await initHandoffFile(w.db.orm, w.storage, w.actor, { path: 'dir/data.bin', size }, limits))
      .value;

  it('a file of the declared size is published as octet-stream under its own key', async () => {
    const w = await world();
    const started = await start(w, 2048);
    expect(await post(started.upload, new Uint8Array(2048).fill(3))).toBeLessThan(300);

    const done = got(await completeHandoffFile(w.db.orm, w.storage, w.actor, started.file.id));

    expect(done.value.size).toBe(2048);
    const [row] = await w.db.orm
      .select()
      .from(handoffAttachment)
      .where(eq(handoffAttachment.id, started.file.id));
    const finalKey = row?.storageKey ?? '';
    expect(finalKey.startsWith(`workspaces/${w.f.workspaceId}/handoffs/${started.file.id}/`)).toBe(
      true,
    );
    expect(await w.storage.head(finalKey)).toEqual({
      size: 2048,
      contentType: 'application/octet-stream',
    });
    expect(await w.storage.head(stagingKeyOf(w.f.workspaceId, started.file.id))).toBeNull();
    await w.storage.remove(finalKey);
  });

  it('the storage refuses an upload larger than the declared size', async () => {
    const w = await world();
    const started = await start(w, 100);
    expect(await post(started.upload, new Uint8Array(101))).toBeGreaterThanOrEqual(400);
    expect(await w.storage.head(stagingKeyOf(w.f.workspaceId, started.file.id))).toBeNull();
  });

  it('a smaller upload passes the storage and is rejected at complete, objects and row removed', async () => {
    const w = await world();
    const started = await start(w, 100);
    expect(await post(started.upload, new Uint8Array(40))).toBeLessThan(300);

    const refused = await completeHandoffFile(w.db.orm, w.storage, w.actor, started.file.id);

    expect(refused).toMatchObject({ ok: false, status: 422, code: 'file_rejected' });
    expect(await w.storage.head(stagingKeyOf(w.f.workspaceId, started.file.id))).toBeNull();
    expect(
      await w.db.orm
        .select()
        .from(handoffAttachment)
        .where(eq(handoffAttachment.id, started.file.id)),
    ).toEqual([]);
  });

  it('an object sent with another type than the policy pins is refused by the storage', async () => {
    const w = await world();
    const started = await start(w, 100);
    const form = new FormData();
    for (const [name, value] of Object.entries(started.upload.fields ?? {})) {
      form.append(name, name === 'Content-Type' ? 'text/html' : value);
    }
    form.append('file', new Blob([new Uint8Array(100)]));
    const res = await fetch(started.upload.url, { method: 'POST', body: form });
    await res.arrayBuffer();
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
