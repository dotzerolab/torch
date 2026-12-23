// How a client_id becomes a known client, and how a client proves it is that client.
//
// Two kinds of client identifier, neither stored:
//   - an `https` address: a metadata document the client publishes (cimd.ts);
//   - `dcr_` + a sealed registration (seal.ts, purpose `dcr`): the registration itself, signed with OAUTH_SIGNING_KEY.
// A client with a secret gets `HMAC(key, "secret." + client_id)`: derived, so there is no secret to store either.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { sanitizeClientName } from '@torch/shared/client-name';
import { isAllowedRedirectUri } from '@torch/shared/oauth-redirect';
import type { fetchClientMetadata } from './cimd.ts';
import { seal, unseal } from './seal.ts';

export type AuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
export const AUTH_METHODS: readonly AuthMethod[] = [
  'none',
  'client_secret_basic',
  'client_secret_post',
];

export type ResolvedClient = {
  clientId: string;
  /** `cimd`: the id is an https address of a metadata document. `dcr`: the id is a sealed registration. */
  kind: 'cimd' | 'dcr';
  /** Sanitised name, safe to show on the consent page. */
  name: string;
  redirectUris: string[];
  authMethod: AuthMethod;
};

/** The most characters of a client_id: the stored grants and codes check it, and it travels in the authorize query. */
export const MAX_CLIENT_ID_LENGTH = 2048;
/** The most redirect addresses one client may register. */
export const MAX_REDIRECT_URIS = 10;
export const DCR_PREFIX = 'dcr_';

/** What a sealed registration holds: name, redirect addresses, authentication method, issue time (seconds). */
type DcrPayload = { n: string; r: string[]; m: AuthMethod; t: number };

export type Registration = {
  name: string;
  redirectUris: readonly string[];
  authMethod: AuthMethod;
};

/** The client_id of a registration: `dcr_` and the sealed registration. The caller checks the length. */
export function createDcrClientId(
  key: Uint8Array,
  registration: Registration,
  issuedAt: Date,
): string {
  const payload: DcrPayload = {
    n: registration.name,
    r: [...registration.redirectUris],
    m: registration.authMethod,
    t: Math.floor(issuedAt.getTime() / 1000),
  };
  return `${DCR_PREFIX}${seal(key, 'dcr', payload)}`;
}

function isDcrPayload(value: unknown): value is DcrPayload {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.n === 'string' &&
    Array.isArray(v.r) &&
    v.r.length >= 1 &&
    v.r.length <= MAX_REDIRECT_URIS &&
    v.r.every((uri) => typeof uri === 'string' && isAllowedRedirectUri(uri)) &&
    typeof v.m === 'string' &&
    (AUTH_METHODS as readonly string[]).includes(v.m) &&
    typeof v.t === 'number'
  );
}

export type ResolveDeps = {
  /** OAUTH_SIGNING_KEY; null when it is not set (no sealed registration resolves). */
  key: Uint8Array | null;
  cimd: typeof fetchClientMetadata;
  now: () => Date;
};

/** The client a client_id names, or null: unknown, malformed, changed, or its document could not be used. */
export async function resolveClient(
  clientId: string,
  deps: ResolveDeps,
): Promise<ResolvedClient | null> {
  if (
    typeof clientId !== 'string' ||
    clientId.length === 0 ||
    clientId.length > MAX_CLIENT_ID_LENGTH
  ) {
    return null;
  }
  if (clientId.startsWith('https://')) return deps.cimd(clientId, { now: deps.now });
  if (clientId.startsWith(DCR_PREFIX) && deps.key) {
    const payload = unseal<unknown>(deps.key, 'dcr', clientId.slice(DCR_PREFIX.length), deps.now());
    if (!isDcrPayload(payload)) return null;
    return {
      clientId,
      kind: 'dcr',
      name: sanitizeClientName(payload.n),
      redirectUris: [...payload.r],
      authMethod: payload.m,
    };
  }
  return null;
}

/** The secret of a client that asked for one: derived from the key and the client_id, never stored. */
export function clientSecretFor(key: Uint8Array, clientId: string): string {
  return createHmac('sha256', key).update(`secret.${clientId}`).digest('base64url');
}

/**
 * Whether what a client presented at the token endpoint fits its registration. A public client (`none`) must present
 * no secret at all; a client with a secret must present exactly its own, compared in constant time.
 */
export function verifyClientSecret(
  client: Pick<ResolvedClient, 'clientId' | 'authMethod'>,
  presented: string | undefined,
  key: Uint8Array | null,
): boolean {
  if (client.authMethod === 'none') return presented === undefined;
  if (key === null || typeof presented !== 'string') return false;
  const expected = Buffer.from(clientSecretFor(key, client.clientId));
  const actual = Buffer.from(presented);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
