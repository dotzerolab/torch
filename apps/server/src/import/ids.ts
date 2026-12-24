// The ids an import gives to what it creates. They come from the workspace, the kind and the id in the source, so a
// second run finds its own rows again and never makes a copy. An id carries no authority: every read checks access
// against the row, so a guessable id grants nothing.
import { createHash } from 'node:crypto';
import { IMPORT_KINDS, type ImportKind } from '@torch/shared/import-access';

type IdKind = ImportKind | 'embedded_file' | 'service_member';

const KINDS: readonly string[] = [...IMPORT_KINDS, 'embedded_file', 'service_member'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Part of what is hashed, so the ids of this scheme never collide with any other use of the same three values. */
const SCHEME = 'torch.import.v1';

/**
 * SHA-256 of the list (scheme, workspace, kind, external id) as JSON, the first 16 bytes, written as a UUID of
 * version 8 (the version and variant bits are set, the rest is the hash). A list, not a joined string, so no value
 * can move a character into its neighbour.
 */
export function importedId(workspaceId: string, kind: IdKind, externalId: string): string {
  if (!UUID.test(workspaceId)) throw new Error('importedId needs a workspace id');
  if (!KINDS.includes(kind)) throw new Error('importedId: unknown kind');
  if (externalId === '') throw new Error('importedId needs an external id');
  const bytes = createHash('sha256')
    .update(JSON.stringify([SCHEME, workspaceId.toLowerCase(), kind, externalId]))
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
