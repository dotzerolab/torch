// The shape of the secrets of a connected client: a fixed prefix that names the kind, then 43 base64url characters
// (a 256-bit secret). The prefix is what a secret scanner matches (`.gitleaks.toml`, rule `torch-member-secret`) and
// what keeps the kinds apart: a personal token is never taken for an access token, a refresh token or a code, and
// none of them for a service token (`trch_`, v1/token-format.ts), whose prefix none of these starts with. Only the
// hash is stored.
import { generateToken, hashToken } from '../auth/tokens.ts';

export const MEMBER_TOKEN_PREFIXES = {
  personal: 'trchp_',
  access: 'trcha_',
  refresh: 'trchr_',
  code: 'trchc_',
} as const;
export type SecretKind = keyof typeof MEMBER_TOKEN_PREFIXES;

/** How much of a secret a person sees to tell tokens apart. */
const DISPLAY_PREFIX_LENGTH = 10;
const BODY = '[A-Za-z0-9_-]{43}';
const SHAPES: Record<SecretKind, RegExp> = {
  personal: new RegExp(`^${MEMBER_TOKEN_PREFIXES.personal}${BODY}$`),
  access: new RegExp(`^${MEMBER_TOKEN_PREFIXES.access}${BODY}$`),
  // A refresh token also names its connection and carries a MAC (oauth/refresh-token.ts): 43 characters, a dot, 22, a dot, 22.
  refresh: new RegExp(
    `^${MEMBER_TOKEN_PREFIXES.refresh}${BODY}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{22}$`,
  ),
  code: new RegExp(`^${MEMBER_TOKEN_PREFIXES.code}${BODY}$`),
};

export type GeneratedSecret = { secret: string; hash: string; prefix: string };

/** A new secret of `kind` with its stored hash and display prefix. The secret leaves the process once, to the person. */
/** Refresh tokens are made by `issueRefreshToken` (they name their connection and need the signing key). */
export function generateSecret(kind: Exclude<SecretKind, 'refresh'>): GeneratedSecret {
  const secret = `${MEMBER_TOKEN_PREFIXES[kind]}${generateToken()}`;
  return { secret, hash: hashToken(secret), prefix: secret.slice(0, DISPLAY_PREFIX_LENGTH) };
}

/** Cheap shape check before hashing or querying: the value comes from a request header or body. */
export function isWellFormedSecret(kind: SecretKind, value: unknown): value is string {
  return typeof value === 'string' && SHAPES[kind].test(value);
}

/** The kind a value is well formed as, or null: nothing is hashed or queried for a value that is none. */
export function secretKindOf(value: unknown): SecretKind | null {
  for (const kind of Object.keys(SHAPES) as SecretKind[]) {
    if (isWellFormedSecret(kind, value)) return kind;
  }
  return null;
}
