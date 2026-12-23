// Validation of an authorization request (RFC 6749 section 4.1.1, RFC 7636, RFC 8707). The order is the one of RFC 6749
// section 4.1.2.1: until the client and the redirect address are known and match, nothing is ever sent to the address
// in the query (an error there would make this server an open redirector), so the answer is a page. From then on every
// error goes back to the client's redirect address with `error`, `state` and `iss` (RFC 9207).
import { randomBytes } from 'node:crypto';
import { type McpScope, OFFERED_SCOPES, parseScopeString } from '@torch/shared/mcp-scopes';
import { redirectMatches } from '@torch/shared/oauth-redirect';
import type { ResolvedClient } from './clients.ts';
import type { OAuthUrls } from './urls.ts';

/** What the consent page shows and what a code is made from; sealed into the request cookie for 15 minutes. */
export type AuthRequest = {
  /** 16 random bytes, base64url: names the request in the address of the consent page. */
  id: string;
  clientId: string;
  clientKind: 'cimd' | 'dcr';
  clientName: string;
  /** The address the client presented (a loopback address keeps the port it asked for). */
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: McpScope[];
  resource: string;
};

export type ParsedAuthorizeQuery =
  | { ok: true; request: AuthRequest }
  | { ok: false; page: 'invalid_client' | 'invalid_redirect' }
  | { ok: false; redirect: string };

export type AuthorizeQueryDeps = {
  resolveClient(clientId: string): Promise<ResolvedClient | null>;
  urls: OAuthUrls;
  /** The scopes this instance offers; only a test passes anything but the default. */
  offered?: readonly McpScope[];
};

export const MAX_STATE_LENGTH = 500;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** `base` with `error` (and `state`, when there is one) and `iss` added to its query. */
export function errorRedirect(
  base: string,
  urls: OAuthUrls,
  error: string,
  state: string | null,
  description?: string,
): string {
  const url = new URL(base);
  url.searchParams.set('error', error);
  if (description) url.searchParams.set('error_description', description);
  if (state !== null) url.searchParams.set('state', state);
  url.searchParams.set('iss', urls.issuer);
  return url.toString();
}

/** The one value of a parameter: `undefined` when absent, `'repeated'` when it was sent twice or more. */
function single(query: URLSearchParams, name: string): string | undefined | 'repeated' {
  const all = query.getAll(name);
  if (all.length > 1) return 'repeated';
  return all[0];
}

const withoutOneTrailingSlash = (value: string) =>
  value.endsWith('/') ? value.slice(0, -1) : value;

export async function parseAuthorizeQuery(
  query: URLSearchParams,
  deps: AuthorizeQueryDeps,
): Promise<ParsedAuthorizeQuery> {
  // 1. The client. A missing, repeated or unknown identifier is a page: there is nowhere safe to send the person.
  const clientId = single(query, 'client_id');
  if (clientId === undefined || clientId === 'repeated' || clientId === '') {
    return { ok: false, page: 'invalid_client' };
  }
  const client = await deps.resolveClient(clientId);
  if (!client) return { ok: false, page: 'invalid_client' };

  // 2. The redirect address: required, once, and one of the registered ones (loopback ports aside).
  const redirectUri = single(query, 'redirect_uri');
  if (
    redirectUri === undefined ||
    redirectUri === 'repeated' ||
    !client.redirectUris.some((registered) => redirectMatches(registered, redirectUri))
  ) {
    return { ok: false, page: 'invalid_redirect' };
  }

  // From here on, errors go to the client.
  const fail = (error: string, state: string | null, description?: string) => ({
    ok: false as const,
    redirect: errorRedirect(redirectUri, deps.urls, error, state, description),
  });

  // `state` first: it is echoed on every later error, so an unusable one must not be.
  const rawState = single(query, 'state');
  if (rawState === 'repeated') return fail('invalid_request', null, 'state was sent twice');
  if (rawState !== undefined && rawState.length > MAX_STATE_LENGTH) {
    return fail('invalid_request', null, 'state is too long');
  }
  const state = rawState ?? null;

  // Every parameter this endpoint reads may be sent once.
  for (const name of [
    'response_type',
    'code_challenge',
    'code_challenge_method',
    'scope',
    'resource',
  ]) {
    if (single(query, name) === 'repeated') {
      return fail('invalid_request', state, `${name} was sent twice`);
    }
  }

  if (query.get('response_type') !== 'code') return fail('unsupported_response_type', state);

  if (query.get('code_challenge_method') !== 'S256') {
    return fail('invalid_request', state, 'code_challenge_method must be S256');
  }
  const codeChallenge = query.get('code_challenge');
  if (codeChallenge === null || !CHALLENGE.test(codeChallenge)) {
    return fail('invalid_request', state, 'code_challenge must be 43 base64url characters');
  }

  const scopes = parseScopeString(query.get('scope') ?? undefined, deps.offered ?? OFFERED_SCOPES);
  if (scopes === null) return fail('invalid_scope', state);

  const resource = query.get('resource');
  if (resource !== null && withoutOneTrailingSlash(resource) !== deps.urls.resource) {
    return fail('invalid_target', state);
  }

  return {
    ok: true,
    request: {
      id: randomBytes(16).toString('base64url'),
      clientId: client.clientId,
      clientKind: client.kind,
      clientName: client.name,
      redirectUri,
      state,
      codeChallenge,
      scopes,
      resource: deps.urls.resource,
    },
  };
}
