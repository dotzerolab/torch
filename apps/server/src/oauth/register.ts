// POST /oauth/register: dynamic client registration (RFC 7591) with nothing stored. The answer's client_id is
// `dcr_` + the registration sealed with OAUTH_SIGNING_KEY (clients.ts), so there is no table to fill, to clean or to
// leak, and a flood of registrations costs the server only the HMAC. A client that asks for a secret gets one derived
// from the key and its client_id.
import { sanitizeClientName } from '@torch/shared/client-name';
import { OFFERED_SCOPES, parseScopeString } from '@torch/shared/mcp-scopes';
import { isAllowedRedirectUri } from '@torch/shared/oauth-redirect';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { clientIp, clientKey, createRateLimiter } from '../auth/rate-limit.ts';
import {
  AUTH_METHODS,
  type AuthMethod,
  clientSecretFor,
  createDcrClientId,
  MAX_CLIENT_ID_LENGTH,
  MAX_REDIRECT_URIS,
} from './clients.ts';
import type { McpConfig } from './config.ts';

export type RegisterDeps = {
  config: McpConfig;
  trustProxy: boolean;
  now?: () => Date;
};

/** The most a registration request may weigh. */
export const MAX_REGISTRATION_BYTES = 16 * 1024;
const REGISTRATIONS_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const SUPPORTED_GRANTS = ['authorization_code', 'refresh_token'] as const;

type RegistrationError = 'invalid_redirect_uri' | 'invalid_client_metadata';

const refuse = (c: Context, error: RegistrationError, description: string) =>
  c.json({ error, error_description: description }, 400, {
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  });

/** A list of strings that is a non-empty subset of `allowed`, or null. Duplicates are merged. */
function subsetOf<T extends string>(value: unknown, allowed: readonly T[]): T[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const picked: T[] = [];
  for (const item of value) {
    const match = allowed.find((candidate) => candidate === item);
    if (match === undefined) return null;
    if (!picked.includes(match)) picked.push(match);
  }
  return picked;
}

export function createRegisterRoute(deps: RegisterDeps): Hono {
  const now = deps.now ?? (() => new Date());
  const limiter = createRateLimiter({
    limit: REGISTRATIONS_PER_HOUR,
    windowMs: HOUR_MS,
    now: () => now().getTime(),
  });
  const app = new Hono();

  app.post(
    '/register',
    // Off without the key (or when MCP is switched off): the route does not exist.
    async (c, next) => {
      if (!deps.config.enabled || !deps.config.signingKey)
        return c.json({ error: 'not_found' }, 404);
      return next();
    },
    async (c, next) => {
      const limited = limiter.hit(clientKey(clientIp(c.req.raw, c.env, deps.trustProxy)));
      if (limited.allowed) return next();
      return c.json(
        { error: 'rate_limited', error_description: 'Too many registrations. Try again later.' },
        429,
        { 'Retry-After': String(limited.retryAfterSeconds), 'Cache-Control': 'no-store' },
      );
    },
    bodyLimit({
      maxSize: MAX_REGISTRATION_BYTES,
      onError: (c) =>
        c.json(
          { error: 'invalid_client_metadata', error_description: 'The request body is too large.' },
          413,
          { 'Cache-Control': 'no-store' },
        ),
    }),
    async (c) => {
      const key = deps.config.signingKey as Uint8Array;

      const mediaType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
      let body: unknown;
      try {
        body = mediaType === 'application/json' ? await c.req.json() : undefined;
      } catch {
        body = undefined;
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return refuse(c, 'invalid_client_metadata', 'The body must be a JSON object.');
      }
      const metadata = body as Record<string, unknown>;

      const uris = metadata.redirect_uris;
      if (
        !Array.isArray(uris) ||
        uris.length < 1 ||
        uris.length > MAX_REDIRECT_URIS ||
        !uris.every((uri) => typeof uri === 'string' && isAllowedRedirectUri(uri))
      ) {
        return refuse(
          c,
          'invalid_redirect_uri',
          `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} https addresses, or http addresses on 127.0.0.1, [::1] or localhost, without fragment or credentials.`,
        );
      }
      const redirectUris = [...new Set(uris as string[])];

      const authMethod: AuthMethod | null =
        metadata.token_endpoint_auth_method === undefined
          ? 'none'
          : (AUTH_METHODS.find((method) => method === metadata.token_endpoint_auth_method) ?? null);
      if (authMethod === null) {
        return refuse(c, 'invalid_client_metadata', 'Unsupported token_endpoint_auth_method.');
      }

      const grantTypes =
        metadata.grant_types === undefined
          ? [...SUPPORTED_GRANTS]
          : subsetOf(metadata.grant_types, SUPPORTED_GRANTS);
      if (grantTypes === null) {
        return refuse(c, 'invalid_client_metadata', 'Unsupported grant_types.');
      }
      const responseTypes =
        metadata.response_types === undefined
          ? ['code']
          : subsetOf(metadata.response_types, ['code']);
      if (responseTypes === null) {
        return refuse(c, 'invalid_client_metadata', 'Unsupported response_types.');
      }
      if (metadata.scope !== undefined && typeof metadata.scope !== 'string') {
        return refuse(c, 'invalid_client_metadata', 'scope must be a string.');
      }
      const scopes = parseScopeString(metadata.scope as string | undefined, OFFERED_SCOPES);
      if (scopes === null) {
        return refuse(
          c,
          'invalid_client_metadata',
          `scope must name only: ${OFFERED_SCOPES.join(' ')}.`,
        );
      }

      const name = sanitizeClientName(metadata.client_name);
      const issuedAt = now();
      const clientId = createDcrClientId(key, { name, redirectUris, authMethod }, issuedAt);
      // The id travels in the authorize query and is stored by the grant and the code: it must fit their checks.
      if (clientId.length > MAX_CLIENT_ID_LENGTH) {
        return refuse(
          c,
          'invalid_client_metadata',
          'The registration is too large: use fewer or shorter redirect_uris.',
        );
      }

      const answer: Record<string, unknown> = {
        client_id: clientId,
        client_id_issued_at: Math.floor(issuedAt.getTime() / 1000),
        client_name: name,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: grantTypes,
        response_types: responseTypes,
        scope: scopes.join(' '),
      };
      if (authMethod !== 'none') {
        answer.client_secret = clientSecretFor(key, clientId);
        answer.client_secret_expires_at = 0;
      }
      return c.json(answer, 201, { 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    },
  );

  return app;
}
