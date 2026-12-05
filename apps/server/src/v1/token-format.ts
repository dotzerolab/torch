// The shape of a service token: `trch_` + 43 base64url characters (a 256-bit secret), 48 characters in all. The fixed
// prefix is what a secret scanner matches (`.gitleaks.toml`, rule `torch-service-token`); the hash is all the database
// stores. Session and sign-in tokens never carry the prefix, so the two kinds cannot be confused.
import { generateToken, hashToken } from '../auth/tokens.ts';

const TOKEN_PREFIX = 'trch_';
/** How much of the secret an admin sees to tell tokens apart: the fixed prefix plus six random characters. */
const DISPLAY_PREFIX_LENGTH = TOKEN_PREFIX.length + 6;
const SERVICE_TOKEN_SHAPE = /^trch_[A-Za-z0-9_-]{43}$/;

export type GeneratedServiceToken = { secret: string; hash: string; prefix: string };

/** A new secret with its stored hash and its display prefix. The secret leaves the process once, to the caller. */
export function generateServiceToken(): GeneratedServiceToken {
  const secret = `${TOKEN_PREFIX}${generateToken()}`;
  return { secret, hash: hashToken(secret), prefix: secret.slice(0, DISPLAY_PREFIX_LENGTH) };
}

/** Cheap shape check before hashing or querying: the value comes from a request header. */
export function isWellFormedServiceToken(value: unknown): value is string {
  return typeof value === 'string' && SERVICE_TOKEN_SHAPE.test(value);
}
