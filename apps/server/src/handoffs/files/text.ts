// Reading a text file of a handoff as data (spec §7 `handoff_read_file`): at most 200 KB, a range read of the stored
// object (never the whole of a large one), refused when it is not UTF-8 text. The answer is a string in JSON: nothing is
// ever served as a page, a script or a download from here. The party checks are the ones of the download URL.
import type { Orm } from '../../db.ts';
import type { FileStorage } from '../../files/storage.ts';
import type { ClientActor } from '../../permissions/load-actor.ts';
import { type HandoffResult, refuse } from '../errors.ts';
import { findReadableFile } from './read.ts';

/** The most a text read returns, and the largest file it accepts: 200 KB. */
export const HANDOFF_TEXT_MAX_BYTES = 204_800;

export async function readHandoffText(
  orm: Orm,
  storage: FileStorage,
  requested: ClientActor,
  fileId: string,
): Promise<HandoffResult<{ text: string; truncated: false }>> {
  const found = await findReadableFile(orm, requested, fileId);
  if (!found.ok) return found;
  const file = found.value;
  // The size was verified when the file was published, so the declared size is the size: a larger file is refused
  // before the storage is asked for a byte.
  if (file.sizeBytes > HANDOFF_TEXT_MAX_BYTES) {
    return refuse('file_too_large_to_read', 413, { details: { maxBytes: HANDOFF_TEXT_MAX_BYTES } });
  }

  let bytes: Uint8Array;
  try {
    // A range read of the declared size; whatever a misbehaving storage sends beyond it is dropped.
    bytes = (await storage.readStart(file.storageKey, file.sizeBytes)).subarray(0, file.sizeBytes);
  } catch {
    return refuse('storage_unavailable', 503);
  }
  if (bytes.length === 0) return refuse('storage_unavailable', 503);

  if (bytes.includes(0)) return refuse('not_text', 415);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ok: true, value: { text, truncated: false } };
  } catch {
    return refuse('not_text', 415);
  }
}
