// Builders for the handoff file tests: a verified staged file (row and object) without going through the upload.
import { handoffAttachment } from '@torch/shared/db/schema';
import { foldPathKey } from '@torch/shared/mutations/handoff-file';
import type { FakeStorage } from '../../files/fake-storage.ts';
import { handoffAttemptKeyOf } from '../../files/keys.ts';
import type { Parties } from '../test-helpers.ts';

export const OCTET = 'application/octet-stream';

/** A ready, unattached file of `who`, with its object in `storage` unless `bytes` is null. Returns its id and key. */
export async function readyFile(
  { db, f }: Parties,
  storage: FakeStorage,
  who: keyof Parties['f']['members'],
  over: { path?: string; size?: number; bytes?: Uint8Array | null } = {},
) {
  const id = crypto.randomUUID();
  const path = over.path ?? 'docs/readme.txt';
  const bytes = over.bytes === undefined ? new Uint8Array(over.size ?? 10).fill(1) : over.bytes;
  const key = handoffAttemptKeyOf(f.workspaceId, id, crypto.randomUUID());
  await db.orm.insert(handoffAttachment).values({
    id,
    workspaceId: f.workspaceId,
    uploaderId: f.members[who].id,
    path,
    pathKey: foldPathKey(path),
    sizeBytes: over.size ?? bytes?.length ?? 10,
    storageKey: key,
    status: 'ready',
    readyAt: new Date(),
  });
  if (bytes) storage.put(key, bytes, OCTET);
  return { id, key, path };
}
