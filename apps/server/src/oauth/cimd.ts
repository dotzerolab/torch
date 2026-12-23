// Client ID Metadata Documents: a client whose client_id is an https address publishes its own description (name,
// redirect addresses) at that address, and we fetch it. The fetch goes through `safeFetchJson` (no private
// addresses, no redirects, small, fast) and only its two limits are passed on: nothing a caller supplies can loosen
// the guard.
import { sanitizeClientName } from '@torch/shared/client-name';
import { isAllowedRedirectUri } from '@torch/shared/oauth-redirect';
import { MAX_CLIENT_ID_LENGTH, MAX_REDIRECT_URIS, type ResolvedClient } from './clients.ts';
import { SafeFetchError, safeFetchJson } from './safe-fetch.ts';

const FETCH_TIMEOUT_MS = 5000;
const FETCH_MAX_BYTES = 64 * 1024;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 500;
/**
 * The most metadata fetches running at once in this process, whatever asked for them. Resolving an `https` client_id
 * is an outbound request that a stranger can trigger from an address-only URL, so a flood of distinct addresses cannot
 * open more than this many connections: the rest count as unresolved (the page says the client is unknown).
 */
export const MAX_FETCHES_IN_FLIGHT = 20;
let fetchesInFlight = 0;
const FORBIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\s\\]/u;
const DOT_SEGMENT = /(^|\/)(\.|\.\.|%2e|%2e\.|\.%2e|%2e%2e)(\/|$)/i;

type CacheEntry = { client: ResolvedClient; expiresAt: number };

/** Successes only, per client_id, ten minutes, at most 500 documents; also the fetches in flight, so one address is fetched once at a time. */
export type ClientMetadataCache = {
  entries: Map<string, CacheEntry>;
  inflight: Map<string, Promise<ResolvedClient | null>>;
  readonly size: number;
};

export function createClientMetadataCache(): ClientMetadataCache {
  const entries = new Map<string, CacheEntry>();
  return {
    entries,
    inflight: new Map(),
    get size() {
      return entries.size;
    },
  };
}

const sharedCache = createClientMetadataCache();

export type ClientMetadataDeps = {
  fetch?: typeof safeFetchJson;
  now: () => Date;
  /** Tests pass their own; the default is shared by the process. */
  cache?: ClientMetadataCache;
};

/** An https address with a path (not just `/`), no fragment, no credentials, no dot segments, at most 2048 characters. */
function isAcceptableClientIdUrl(clientId: string): boolean {
  if (typeof clientId !== 'string' || !clientId.startsWith('https://')) return false;
  if (clientId.length > MAX_CLIENT_ID_LENGTH || clientId.includes('#')) return false;
  // What the URL parser would drop or rewrite (controls, formatting characters, spaces, backslashes) is refused, so the
  // stored id and the host shown to people are the string that was checked.
  if (FORBIDDEN_CHARACTERS.test(clientId)) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.hostname === '') return false;
  const rawPath = /^https:\/\/[^/?]+(\/[^?]*)?/.exec(clientId)?.[1] ?? '';
  if (rawPath === '' || rawPath === '/' || DOT_SEGMENT.test(rawPath)) return false;
  return true;
}

function toClient(clientId: string, document: unknown): ResolvedClient | null {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return null;
  const fields = document as Record<string, unknown>;
  if (fields.client_id !== clientId) return null;

  const uris = fields.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) return null;
  if (!uris.every((uri) => typeof uri === 'string' && isAllowedRedirectUri(uri))) return null;

  // Clients identified by a document are public clients: PKCE protects them, there is no secret to keep.
  const method = fields.token_endpoint_auth_method;
  if (method !== undefined && method !== 'none') return null;

  return {
    clientId,
    kind: 'cimd',
    name: sanitizeClientName(fields.client_name),
    redirectUris: [...(uris as string[])],
    authMethod: 'none',
  };
}

/**
 * The client a metadata-document `client_id` describes, or null: the address is not acceptable, the fetch failed for
 * any reason, or the document does not describe this client (id differs, redirect addresses invalid, a client that
 * says it has a secret).
 */
export async function fetchClientMetadata(
  clientId: string,
  deps: ClientMetadataDeps,
): Promise<ResolvedClient | null> {
  if (!isAcceptableClientIdUrl(clientId)) return null;
  const cache = deps.cache ?? sharedCache;
  const at = deps.now().getTime();

  const cached = cache.entries.get(clientId);
  if (cached && cached.expiresAt > at) return cached.client;
  if (cached) cache.entries.delete(clientId);

  const running = cache.inflight.get(clientId);
  if (running) return running;
  if (fetchesInFlight >= MAX_FETCHES_IN_FLIGHT) return null;

  const fetch = deps.fetch ?? safeFetchJson;
  fetchesInFlight += 1;
  const work = (async () => {
    let document: unknown;
    try {
      document = await fetch(clientId, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES });
    } catch (error) {
      if (error instanceof SafeFetchError) return null;
      throw error;
    } finally {
      fetchesInFlight -= 1;
    }
    const client = toClient(clientId, document);
    if (client) {
      // Drop what has expired first, then the oldest, so the cache never holds more than the limit.
      if (cache.entries.size >= CACHE_MAX_ENTRIES) {
        for (const [key, entry] of cache.entries) {
          if (entry.expiresAt <= at) cache.entries.delete(key);
        }
        while (cache.entries.size >= CACHE_MAX_ENTRIES) {
          const oldest = cache.entries.keys().next().value;
          if (oldest === undefined) break;
          cache.entries.delete(oldest);
        }
      }
      cache.entries.set(clientId, { client, expiresAt: at + CACHE_TTL_MS });
    }
    return client;
  })().finally(() => cache.inflight.delete(clientId));
  cache.inflight.set(clientId, work);
  return work;
}
