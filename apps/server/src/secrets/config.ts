// The secrets key and the import's size limits from the environment. A malformed value stops the server at startup
// instead of failing on the first import; the messages name variables only, never a value (the key is a secret, and a
// value that is too short is still most of one).

export type SecretsConfig = {
  /**
   * SECRETS_KEY decoded (at least 32 bytes), or null: without it the import is off and nothing is sealed. It is the
   * master key; what is stored is sealed with a key derived from it for one purpose and one row.
   */
  key: Uint8Array | null;
  /** IMPORT_MAX_FILE_BYTES: the largest file one import copies. */
  maxFileBytes: number;
  /** IMPORT_MAX_TOTAL_BYTES: the most the files of one run may add up to. */
  maxTotalBytes: number;
};

export class SecretsConfigError extends Error {
  override name = 'SecretsConfigError';
}

const MIN_KEY_BYTES = 32;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const DEFAULT_MAX_FILE_BYTES = 524_288_000;
const DEFAULT_MAX_TOTAL_BYTES = 53_687_091_200;

function readKey(raw: string | undefined): Uint8Array | null {
  if (raw === undefined || raw === '') return null;
  const fail = () =>
    new SecretsConfigError(
      `SECRETS_KEY must be base64url (no padding) and decode to at least ${MIN_KEY_BYTES} bytes`,
    );
  if (!BASE64URL.test(raw)) throw fail();
  const bytes = new Uint8Array(Buffer.from(raw, 'base64url'));
  if (bytes.length < MIN_KEY_BYTES) throw fail();
  return bytes;
}

function readBytes(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new SecretsConfigError(`${name} must be a whole number of bytes, at least 1`);
  }
  return value;
}

export function readSecretsConfig(env: Record<string, string | undefined>): SecretsConfig {
  const key = readKey(env.SECRETS_KEY);
  const maxFileBytes = readBytes(env, 'IMPORT_MAX_FILE_BYTES', DEFAULT_MAX_FILE_BYTES);
  const maxTotalBytes = readBytes(env, 'IMPORT_MAX_TOTAL_BYTES', DEFAULT_MAX_TOTAL_BYTES);
  if (maxFileBytes > maxTotalBytes) {
    throw new SecretsConfigError(
      'IMPORT_MAX_FILE_BYTES must not be larger than IMPORT_MAX_TOTAL_BYTES',
    );
  }
  return { key, maxFileBytes, maxTotalBytes };
}
