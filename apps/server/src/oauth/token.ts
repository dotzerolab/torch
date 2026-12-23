// POST /oauth/token: the code exchange and the rotating refresh token (RFC 6749 sections 4.1.3 and 6, RFC 7636, RFC 8707).
//
// The order of the checks is part of the security of this endpoint:
//   1. the rate limit, before anything is read or resolved (an https client_id is resolved by an outbound request);
//   2. the shape of the request: a form, at most 8 KiB, no field twice, a known grant type;
//   3. the client, by its credentials (client-auth.ts);
//   4. the grant: for a code, its shape, the row, the client it belongs to, replay, expiry, the redirect address, the
//      PKCE verifier; only then the transaction that locks the person, looks at them again and spends the code with ONE
//      conditional update. For a refresh token, the row is found, the person locked, then the grant locked and read again.
//
// Locks. Everything that writes a person's credentials takes the person's member row first (`for no key update`, the
// lock `createPersonalToken` and the deactivation take) and only then rows of the grant, so two of them never wait for
// each other in a circle. A deactivation that commits first is seen under the lock; one that waits revokes what this
// transaction made.
//
// Secrets: the code, the verifier, the client secret, the refresh token and the access token are never logged and
// never stored (the database gets their SHA-256).
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mcpGrant, member, memberToken, oauthCode } from '@torch/shared/db/schema';
import {
  allowedScopes,
  type McpScope,
  OFFERED_SCOPES,
  parseScopeString,
} from '@torch/shared/mcp-scopes';
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { recordAudit } from '../audit/log.ts';
import { clientIp, clientKey, createRateLimiter } from '../auth/rate-limit.ts';
import { hashToken } from '../auth/tokens.ts';
import type { Orm } from '../db.ts';
import { generateSecret, isWellFormedSecret } from '../tokens/format.ts';
import { authenticateClient } from './client-auth.ts';
import type { ResolvedClient } from './clients.ts';
import { revokeGrant } from './grants.ts';
import { issueRefreshToken, readRefreshToken } from './refresh-token.ts';
import type { OAuthUrls } from './urls.ts';

export type TokenDeps = {
  orm: Orm;
  key: Uint8Array;
  urls: OAuthUrls;
  trustProxy: boolean;
  now: () => Date;
  resolveClient(clientId: string): Promise<ResolvedClient | null>;
  offered?: readonly McpScope[];
};

export const MAX_TOKEN_REQUEST_BYTES = 8 * 1024;
const REQUESTS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The access token lives an hour; the refresh token thirty days from its last use; the connection a year. */
export const ACCESS_TOKEN_TTL_MS = HOUR_MS;
export const REFRESH_TOKEN_TTL_MS = 30 * DAY_MS;
export const CONNECTION_TTL_MS = 365 * DAY_MS;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'unsupported_grant_type';

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

/** An error answer of the token or revocation endpoint (RFC 6749 section 5.2). */
export function oauthError(
  c: Context,
  status: 400 | 401 | 413,
  error: OAuthErrorCode,
  description?: string,
): Response {
  const headers: Record<string, string> = { ...NO_STORE };
  if (status === 401) headers['WWW-Authenticate'] = 'Basic realm="oauth", charset="UTF-8"';
  return c.json(
    description ? { error, error_description: description } : { error },
    status,
    headers,
  );
}

/** The one value of a form field: undefined when absent. Repeats were refused before this is called. */
const field = (form: URLSearchParams, name: string) => form.get(name) ?? undefined;

const withoutOneTrailingSlash = (value: string) =>
  value.endsWith('/') ? value.slice(0, -1) : value;

/** `base64url(sha256(verifier))` against the stored challenge, in constant time. */
function verifierMatches(verifier: string, challenge: string): boolean {
  const expected = Buffer.from(challenge);
  const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The host of a redirect address as the connection stores it (a loopback address keeps its brackets). */
function hostOf(address: string): string {
  try {
    return new URL(address).hostname.slice(0, 255);
  } catch {
    return 'unknown';
  }
}

type IssuedTokens = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scopes: McpScope[];
};

const tokenAnswer = (c: Context, issued: IssuedTokens) =>
  c.json(
    {
      access_token: issued.accessToken,
      token_type: 'Bearer',
      expires_in: issued.expiresIn,
      refresh_token: issued.refreshToken,
      scope: issued.scopes.join(' '),
    },
    200,
    NO_STORE,
  );

export function createTokenRoute(deps: TokenDeps): Hono {
  const offered = deps.offered ?? OFFERED_SCOPES;
  const limiter = createRateLimiter({
    limit: REQUESTS_PER_MINUTE,
    windowMs: MINUTE_MS,
    now: () => deps.now().getTime(),
  });
  const app = new Hono();

  /** The tokens of one refresh or exchange, made inside the caller's transaction. */
  async function mintAccessToken(
    tx: Parameters<Parameters<Orm['transaction']>[0]>[0],
    input: {
      workspaceId: string;
      memberId: string;
      grantId: string;
      scopes: McpScope[];
      at: Date;
      grantEndsAt: Date;
    },
  ) {
    const made = generateSecret('access');
    // An access token never outlives its connection.
    const expiresAt = new Date(
      Math.min(input.at.getTime() + ACCESS_TOKEN_TTL_MS, input.grantEndsAt.getTime()),
    );
    await tx.insert(memberToken).values({
      workspaceId: input.workspaceId,
      memberId: input.memberId,
      kind: 'oauth',
      grantId: input.grantId,
      prefix: made.prefix,
      tokenHash: made.hash,
      scopes: input.scopes,
      createdAt: input.at,
      expiresAt,
    });
    return {
      secret: made.secret,
      expiresIn: Math.floor((expiresAt.getTime() - input.at.getTime()) / 1000),
    };
  }

  // --- authorization_code ---------------------------------------------------------------------------------------

  async function exchangeCode(c: Context, form: URLSearchParams, client: ResolvedClient) {
    const code = field(form, 'code');
    const redirectUri = field(form, 'redirect_uri');
    const verifier = field(form, 'code_verifier');
    if (code === undefined || redirectUri === undefined || verifier === undefined) {
      return oauthError(
        c,
        400,
        'invalid_request',
        'code, redirect_uri and code_verifier are required.',
      );
    }
    const resource = field(form, 'resource');
    if (resource !== undefined && withoutOneTrailingSlash(resource) !== deps.urls.resource) {
      return oauthError(c, 400, 'invalid_target');
    }
    // A value that is no code is not looked up at all.
    if (!isWellFormedSecret('code', code)) return oauthError(c, 400, 'invalid_grant');

    const at = deps.now();
    const codeHash = hashToken(code);
    const [row] = await deps.orm.select().from(oauthCode).where(eq(oauthCode.codeHash, codeHash));
    // A code of another client is none of this client's business: no hint, and no effect on the real one.
    if (!row || row.clientId !== client.clientId) return oauthError(c, 400, 'invalid_grant');

    // A code that was spent: whoever presents it, the connection made from it is suspect. Revoke it, then refuse.
    if (row.usedAt !== null) {
      await deps.orm.transaction((tx) => revokeSpentCode(tx, row, at));
      return oauthError(c, 400, 'invalid_grant');
    }
    if (row.expiresAt <= at) return oauthError(c, 400, 'invalid_grant');
    if (redirectUri !== row.redirectUri) return oauthError(c, 400, 'invalid_grant');
    if (!VERIFIER.test(verifier) || !verifierMatches(verifier, row.codeChallenge)) {
      return oauthError(c, 400, 'invalid_grant');
    }

    type Outcome =
      | { kind: 'refused' }
      | { kind: 'replay' }
      | { kind: 'issued'; tokens: IssuedTokens };
    const outcome = await deps.orm.transaction(async (tx): Promise<Outcome> => {
      // The person first, as every writer of their credentials does.
      const [person] = await tx
        .select({ role: member.role, kind: member.kind, deactivatedAt: member.deactivatedAt })
        .from(member)
        .where(and(eq(member.workspaceId, row.workspaceId), eq(member.id, row.memberId)))
        .for('no key update');
      if (person?.kind !== 'person' || person.deactivatedAt !== null) return { kind: 'refused' };

      // ONE conditional update spends the code: of any number of exchanges at once, exactly one gets a row back.
      const spent = await tx
        .update(oauthCode)
        .set({ usedAt: at })
        .where(
          and(
            eq(oauthCode.codeHash, codeHash),
            isNull(oauthCode.usedAt),
            gt(oauthCode.expiresAt, at),
          ),
        )
        .returning({ codeHash: oauthCode.codeHash });
      if (spent.length === 0) {
        // Somebody spent it between the read above and this lock: the same replay, seen late.
        const [again] = await tx.select().from(oauthCode).where(eq(oauthCode.codeHash, codeHash));
        if (again?.usedAt) {
          await revokeSpentCode(tx, again, at);
          return { kind: 'replay' };
        }
        return { kind: 'refused' };
      }

      // What the person's role allows right now, of what they allowed at the consent page.
      const allowed = new Set(allowedScopes(person.role, offered));
      const scopes = row.scopes.filter((scope) => allowed.has(scope));
      if (scopes.length === 0) return { kind: 'refused' };

      // The refresh token carries the id of the connection it belongs to, so the id is chosen first.
      const grantId = randomUUID();
      const refresh = issueRefreshToken(deps.key, grantId);
      const grantEndsAt = new Date(at.getTime() + CONNECTION_TTL_MS);
      const [grant] = await tx
        .insert(mcpGrant)
        .values({
          id: grantId,
          workspaceId: row.workspaceId,
          memberId: row.memberId,
          clientId: row.clientId,
          clientKind: row.clientKind,
          clientName: row.clientName,
          redirectHost: hostOf(row.redirectUri),
          scopes,
          createdAt: at,
          expiresAt: grantEndsAt,
          refreshHash: refresh.hash,
          refreshExpiresAt: new Date(at.getTime() + REFRESH_TOKEN_TTL_MS),
        })
        .returning({ id: mcpGrant.id });
      if (!grant) throw new Error('grant insert returned no row');
      await tx.update(oauthCode).set({ grantId: grant.id }).where(eq(oauthCode.codeHash, codeHash));
      const access = await mintAccessToken(tx, {
        workspaceId: row.workspaceId,
        memberId: row.memberId,
        grantId: grant.id,
        scopes,
        at,
        grantEndsAt,
      });
      await recordAudit(tx, {
        workspaceId: row.workspaceId,
        actorMemberId: row.memberId,
        action: 'mcp_grant.created',
        targetType: 'mcp_grant',
        targetId: grant.id,
        metadata: { clientKind: row.clientKind, scopes: scopes.join(' ') },
      });
      return {
        kind: 'issued',
        tokens: {
          accessToken: access.secret,
          refreshToken: refresh.secret,
          expiresIn: access.expiresIn,
          scopes,
        },
      };
    });

    if (outcome.kind === 'issued') return tokenAnswer(c, outcome.tokens);
    return oauthError(c, 400, 'invalid_grant');
  }

  /** The connection a code made, if it made one, ends with its tokens. A code that made none has nothing to end. */
  async function revokeSpentCode(
    tx: Parameters<Parameters<Orm['transaction']>[0]>[0],
    row: typeof oauthCode.$inferSelect,
    at: Date,
  ) {
    if (row.grantId === null) return;
    await revokeGrant(tx, {
      workspaceId: row.workspaceId,
      grantId: row.grantId,
      at,
      actorMemberId: null,
      reason: 'code_replay',
    });
  }

  // --- refresh_token --------------------------------------------------------------------------------------------

  async function refreshTokens(c: Context, form: URLSearchParams, client: ResolvedClient) {
    const presented = field(form, 'refresh_token');
    if (presented === undefined)
      return oauthError(c, 400, 'invalid_request', 'refresh_token is required.');
    const resource = field(form, 'resource');
    if (resource !== undefined && withoutOneTrailingSlash(resource) !== deps.urls.resource) {
      return oauthError(c, 400, 'invalid_target');
    }
    const requestedScope = field(form, 'scope');
    const requested =
      requestedScope === undefined ? null : parseScopeString(requestedScope, offered);
    if (requestedScope !== undefined && requested === null)
      return oauthError(c, 400, 'invalid_scope');
    // The token names its connection; whether this server's key vouches for the name is `macValid`.
    const named = isWellFormedSecret('refresh', presented)
      ? readRefreshToken(deps.key, presented)
      : null;
    if (!named) return oauthError(c, 400, 'invalid_grant');

    const at = deps.now();
    const hash = hashToken(presented);
    const columns = {
      id: mcpGrant.id,
      workspaceId: mcpGrant.workspaceId,
      memberId: mcpGrant.memberId,
    };
    // Unlocked, only to learn whose connection it is: the person's lock has to come before the connection's. First by
    // hash (the current and the previous token, whatever the key), then, for a token the key vouches for, by the name
    // it carries: an old token of any generation.
    let [found] = await deps.orm
      .select(columns)
      .from(mcpGrant)
      .where(or(eq(mcpGrant.refreshHash, hash), eq(mcpGrant.previousRefreshHash, hash)));
    if (!found && named.macValid) {
      [found] = await deps.orm.select(columns).from(mcpGrant).where(eq(mcpGrant.id, named.grantId));
    }
    // A forged token, a token of a connection that does not exist: nothing is found and nothing happens.
    if (!found) return oauthError(c, 400, 'invalid_grant');

    type Outcome =
      | { kind: 'refused' }
      | { kind: 'issued'; tokens: IssuedTokens }
      | { kind: 'scope' };
    const outcome = await deps.orm.transaction(async (tx): Promise<Outcome> => {
      const [person] = await tx
        .select({ role: member.role, kind: member.kind, deactivatedAt: member.deactivatedAt })
        .from(member)
        .where(and(eq(member.workspaceId, found.workspaceId), eq(member.id, found.memberId)))
        .for('no key update');
      // Then the connection, read again under its own lock: what the first read saw may be a rotation ago.
      const [grant] = await tx
        .select()
        .from(mcpGrant)
        .where(and(eq(mcpGrant.workspaceId, found.workspaceId), eq(mcpGrant.id, found.id)))
        .for('update');
      if (!grant || grant.revokedAt !== null) return { kind: 'refused' };

      // An old token, presented again (the previous one, or one the key vouches for that names this connection, of any
      // age): it was stolen, or two clients share one. Either way the connection ends. A token that is neither the
      // current one, nor the previous one, nor vouched for, is a forgery and ends nothing.
      const isCurrent = grant.refreshHash === hash;
      const isOld =
        !isCurrent &&
        (grant.previousRefreshHash === hash || (named.macValid && named.grantId === grant.id));
      if (isOld) {
        await revokeGrant(tx, {
          workspaceId: grant.workspaceId,
          grantId: grant.id,
          at,
          actorMemberId: null,
          reason: 'refresh_reuse',
        });
        return { kind: 'refused' };
      }
      if (!isCurrent) return { kind: 'refused' };
      if (grant.clientId !== client.clientId) return { kind: 'refused' };
      if (
        grant.expiresAt <= at ||
        grant.refreshExpiresAt === null ||
        grant.refreshExpiresAt <= at
      ) {
        return { kind: 'refused' };
      }
      if (person?.kind !== 'person' || person.deactivatedAt !== null) return { kind: 'refused' };

      // The scope may only narrow what the connection was granted; the role caps it again.
      if (requested !== null && !requested.every((scope) => grant.scopes.includes(scope))) {
        return { kind: 'scope' };
      }
      const allowed = new Set(allowedScopes(person.role, offered));
      const scopes = (requested ?? grant.scopes).filter((scope) => allowed.has(scope));
      if (scopes.length === 0) return { kind: 'refused' };

      const refresh = issueRefreshToken(deps.key, grant.id);
      await tx
        .update(mcpGrant)
        .set({
          previousRefreshHash: grant.refreshHash,
          refreshHash: refresh.hash,
          // Thirty days from this use, never past the end of the connection.
          refreshExpiresAt: new Date(
            Math.min(at.getTime() + REFRESH_TOKEN_TTL_MS, grant.expiresAt.getTime()),
          ),
        })
        .where(eq(mcpGrant.id, grant.id));
      const access = await mintAccessToken(tx, {
        workspaceId: grant.workspaceId,
        memberId: grant.memberId,
        grantId: grant.id,
        scopes,
        at,
        grantEndsAt: grant.expiresAt,
      });
      return {
        kind: 'issued',
        tokens: {
          accessToken: access.secret,
          refreshToken: refresh.secret,
          expiresIn: access.expiresIn,
          scopes,
        },
      };
    });

    if (outcome.kind === 'issued') return tokenAnswer(c, outcome.tokens);
    if (outcome.kind === 'scope') return oauthError(c, 400, 'invalid_scope');
    return oauthError(c, 400, 'invalid_grant');
  }

  // --- the route ------------------------------------------------------------------------------------------------

  app.post(
    '/token',
    async (c, next) => {
      const limited = limiter.hit(clientKey(clientIp(c.req.raw, c.env, deps.trustProxy)));
      if (limited.allowed) return next();
      return c.json(
        { error: 'rate_limited', error_description: 'Too many requests. Try again later.' },
        429,
        { ...NO_STORE, 'Retry-After': String(limited.retryAfterSeconds) },
      );
    },
    bodyLimit({
      maxSize: MAX_TOKEN_REQUEST_BYTES,
      onError: (c) => oauthError(c, 413, 'invalid_request', 'The request body is too large.'),
    }),
    async (c) => {
      const type = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
      if (type !== 'application/x-www-form-urlencoded') {
        return oauthError(
          c,
          400,
          'invalid_request',
          'The body must be application/x-www-form-urlencoded.',
        );
      }
      const form = new URLSearchParams(await c.req.text());
      const names = [...form.keys()];
      if (new Set(names).size !== names.length) {
        return oauthError(c, 400, 'invalid_request', 'A parameter was sent twice.');
      }

      const grantType = field(form, 'grant_type');
      if (grantType === undefined)
        return oauthError(c, 400, 'invalid_request', 'grant_type is required.');
      if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
        return oauthError(c, 400, 'unsupported_grant_type');
      }

      const authenticated = await authenticateClient(c.req.header('authorization'), form, {
        resolveClient: deps.resolveClient,
        key: deps.key,
      });
      if (!authenticated.ok) {
        return oauthError(c, authenticated.status, authenticated.error, authenticated.description);
      }

      return grantType === 'authorization_code'
        ? exchangeCode(c, form, authenticated.client)
        : refreshTokens(c, form, authenticated.client);
    },
  );

  return app;
}
