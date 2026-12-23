// The refresh token names its connection and proves it:
//
//   trchr_ <43 random characters> . <grant id, 16 bytes base64url> . <MAC, 16 bytes base64url>
//
// where MAC = first 16 bytes of HMAC-SHA256(OAUTH_SIGNING_KEY, "refresh." random "." grant id). The database stores the
// SHA-256 of the whole token and only that, as for every secret. What the name and the MAC buy: a refresh token of ANY
// age leads to its connection (the table keeps only the current and the previous hash), and only a token this server
// made can say so, so presenting an old one ends the connection (RFC 9700 4.14.2) while a forged one changes nothing.
// A valid current hash works whether or not the MAC checks out, so rotating the key never logs anybody out.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { hashToken } from '../auth/tokens.ts';
import { MEMBER_TOKEN_PREFIXES } from '../tokens/format.ts';

const MIN_KEY_BYTES = 32;
const SHAPE = /^trchr_([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/;
const MAC_BYTES = 16;

const toBase64Url = (uuid: string) =>
  Buffer.from(uuid.replaceAll('-', ''), 'hex').toString('base64url');

function fromBase64Url(value: string): string | null {
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 16 || bytes.toString('base64url') !== value) return null;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function macOf(key: Uint8Array, random: string, grantName: string): Buffer {
  return createHmac('sha256', key)
    .update(`refresh.${random}.${grantName}`)
    .digest()
    .subarray(0, MAC_BYTES);
}

/** A new refresh token of the connection `grantId` (a UUID), with the hash to store. */
export function issueRefreshToken(
  key: Uint8Array,
  grantId: string,
): { secret: string; hash: string } {
  if (key.length < MIN_KEY_BYTES) throw new Error('the signing key must be at least 32 bytes');
  const random = randomBytes(32).toString('base64url');
  const grantName = toBase64Url(grantId);
  const mac = macOf(key, random, grantName).toString('base64url');
  const secret = `${MEMBER_TOKEN_PREFIXES.refresh}${random}.${grantName}.${mac}`;
  return { secret, hash: hashToken(secret) };
}

/**
 * The connection a refresh token names and whether this server's key vouches for it; null when the value is not shaped
 * like a refresh token. `macValid: false` is a token of a key that is gone, or a forgery: the caller treats it as
 * proof of nothing.
 */
export function readRefreshToken(
  key: Uint8Array,
  value: string,
): { grantId: string; macValid: boolean } | null {
  const match = SHAPE.exec(value);
  if (!match) return null;
  const [, random = '', grantName = '', mac = ''] = match;
  const grantId = fromBase64Url(grantName);
  if (grantId === null) return null;
  const presented = Buffer.from(mac, 'base64url');
  if (presented.length !== MAC_BYTES || presented.toString('base64url') !== mac) return null;
  const macValid =
    key.length >= MIN_KEY_BYTES && timingSafeEqual(presented, macOf(key, random, grantName));
  return { grantId, macValid };
}
