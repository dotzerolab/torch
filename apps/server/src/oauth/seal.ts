// Sealed values: a payload and its HMAC-SHA256, so the server can hand a value to a browser or a client and later
// know that it made it, with no table behind it. The payload is SIGNED, NOT HIDDEN: anyone can read it, nobody can
// change it. Nothing secret goes in it.
//
//   value = base64url(json) "." base64url(HMAC-SHA256(key, purpose "." base64url(json)))
//
// The purpose is part of the signed text, so a value made for one use never opens another: a registered client
// identifier (`dcr`) cannot be presented as an authorization request (`authreq`) or a CSRF token (`csrf`). The
// expiry, when there is one, sits inside the signed JSON. The client-secret derivation in clients.ts signs
// "secret." + id: "secret" is not a purpose here, so its inputs and ours can never be equal.
import { createHmac, timingSafeEqual } from 'node:crypto';

export type SealPurpose = 'dcr' | 'authreq' | 'csrf';

const MIN_KEY_BYTES = 32;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** The most characters unseal looks at: longer text is no value of ours and is not worth hashing. */
const MAX_VALUE_LENGTH = 16 * 1024;

type Envelope = { p: unknown; x?: number };

function sign(key: Uint8Array, purpose: SealPurpose, body: string): Buffer {
  return createHmac('sha256', key).update(`${purpose}.${body}`).digest();
}

export function seal(
  key: Uint8Array,
  purpose: SealPurpose,
  payload: unknown,
  expiresAt?: Date,
): string {
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(`the signing key must be at least ${MIN_KEY_BYTES} bytes`);
  }
  const envelope: Envelope = { p: payload };
  if (expiresAt) envelope.x = expiresAt.getTime();
  const body = Buffer.from(JSON.stringify(envelope)).toString('base64url');
  return `${body}.${sign(key, purpose, body).toString('base64url')}`;
}

/**
 * The payload of a value made by `seal` with this key and this purpose, or null: the value is malformed, was changed,
 * belongs to another key or purpose, or has expired (at `expiresAt` itself it is already expired).
 */
export function unseal<T = unknown>(
  key: Uint8Array,
  purpose: SealPurpose,
  value: string,
  now: Date,
): T | null {
  if (key.length < MIN_KEY_BYTES) return null;
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) return null;
  const parts = value.split('.');
  if (parts.length !== 2) return null;
  const [body, mac] = parts as [string, string];
  if (!BASE64URL.test(body) || !BASE64URL.test(mac)) return null;

  const expected = sign(key, purpose, body);
  const presented = Buffer.from(mac, 'base64url');
  // One spelling of the signature only: a differently padded or truncated encoding is not our value.
  if (presented.length !== expected.length || presented.toString('base64url') !== mac) return null;
  if (!timingSafeEqual(presented, expected)) return null;

  let envelope: Envelope;
  try {
    envelope = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Envelope;
  } catch {
    return null;
  }
  if (typeof envelope !== 'object' || envelope === null || !('p' in envelope)) return null;
  if (envelope.x !== undefined && !(typeof envelope.x === 'number' && now.getTime() < envelope.x)) {
    return null;
  }
  return envelope.p as T;
}
