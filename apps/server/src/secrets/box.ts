// Encryption of a secret at rest. The master key (`SECRETS_KEY`) never encrypts anything itself: a key is derived from
// it for one purpose (HKDF-SHA256, the purpose as the info), and each text is sealed with AES-256-GCM under a fresh
// random nonce, with the context (which row it belongs to) as additional data. A sealed text copied to another row,
// opened with another key or with a changed character is refused: `openSecret` answers null, it never throws and it
// never says why. Neither function keeps or logs its inputs.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export type SecretPurpose = 'import-key';

const VERSION = 'v1';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const PURPOSES: readonly string[] = ['import-key'];
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** What the sealed key of an import connection is bound to: its workspace and its row. */
export function importKeyContext(workspaceId: string, connectionId: string): string {
  return `${workspaceId}:${connectionId}`;
}

function derive(master: Uint8Array, purpose: SecretPurpose): Buffer {
  if (master.length < KEY_BYTES)
    throw new Error(`the master key must be at least ${KEY_BYTES} bytes`);
  if (!PURPOSES.includes(purpose)) throw new Error('unknown purpose');
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), purpose, KEY_BYTES));
}

/** `v1.<nonce>.<ciphertext>.<tag>`, each part base64url. */
export function sealSecret(
  master: Uint8Array,
  purpose: SecretPurpose,
  context: string,
  plain: string,
): string {
  const key = derive(master, purpose);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, nonce, ciphertext, tag]
    .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

/** A part must be base64url that decodes and encodes back to itself: no padding, no spare bits, no whitespace. */
function canonical(part: string, bytes?: number): Buffer | null {
  if (part === '' || !BASE64URL.test(part)) return null;
  const decoded = Buffer.from(part, 'base64url');
  if (decoded.toString('base64url') !== part) return null;
  if (bytes !== undefined && decoded.length !== bytes) return null;
  return decoded;
}

/** The plain text, or null when the text is not a v1 seal made with this key, purpose and context. */
export function openSecret(
  master: Uint8Array,
  purpose: SecretPurpose,
  context: string,
  sealed: string,
): string | null {
  try {
    if (typeof sealed !== 'string') return null;
    const parts = sealed.split('.');
    if (parts.length !== 4 || parts[0] !== VERSION) return null;
    const nonce = canonical(parts[1] as string, NONCE_BYTES);
    const tag = canonical(parts[3] as string, TAG_BYTES);
    const ciphertextPart = parts[2] as string;
    // An empty plain text seals to an empty ciphertext, the one part that may be empty.
    const ciphertext = ciphertextPart === '' ? Buffer.alloc(0) : canonical(ciphertextPart);
    if (!nonce || !tag || !ciphertext) return null;
    const decipher = createDecipheriv('aes-256-gcm', derive(master, purpose), nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
