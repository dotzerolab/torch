// POST /oauth/revoke (RFC 7009): a client ends a token it holds. The client authenticates exactly as at the token
// endpoint; a refresh token (of any age: it names its connection) ends the connection and every token under it, an
// access token ends that token only. The answer is 200 for everything that is not a protocol error, a token that is
// unknown or belongs to another client included, so the endpoint never says whether a token exists. Revoking is a
// monotonic write, but it still takes the person's row first, like every writer of their credentials.
import { mcpGrant, memberToken } from '@torch/shared/db/schema';
import { and, eq, isNull, or } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { clientIp, clientKey, createRateLimiter } from '../auth/rate-limit.ts';
import { hashToken } from '../auth/tokens.ts';
import { isWellFormedSecret } from '../tokens/format.ts';
import { authenticateClient } from './client-auth.ts';
import { lockPerson, revokeGrant } from './grants.ts';
import { readRefreshToken } from './refresh-token.ts';
import { MAX_TOKEN_REQUEST_BYTES, oauthError, type TokenDeps } from './token.ts';

const REQUESTS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

export type RevokeDeps = Omit<TokenDeps, 'offered'>;

export function createRevokeRoute(deps: RevokeDeps): Hono {
  const limiter = createRateLimiter({
    limit: REQUESTS_PER_MINUTE,
    windowMs: MINUTE_MS,
    now: () => deps.now().getTime(),
  });
  const app = new Hono();

  async function revokeToken(token: string, clientId: string): Promise<void> {
    const at = deps.now();

    if (isWellFormedSecret('access', token)) {
      // One update: the token of this client's connection, if it is one.
      const [row] = await deps.orm
        .select({ id: memberToken.id, grantId: memberToken.grantId })
        .from(memberToken)
        .where(and(eq(memberToken.tokenHash, hashToken(token)), eq(memberToken.kind, 'oauth')));
      if (!row?.grantId) return;
      const [grant] = await deps.orm
        .select({ clientId: mcpGrant.clientId })
        .from(mcpGrant)
        .where(eq(mcpGrant.id, row.grantId));
      if (grant?.clientId !== clientId) return;
      await deps.orm
        .update(memberToken)
        .set({ revokedAt: at })
        .where(and(eq(memberToken.id, row.id), isNull(memberToken.revokedAt)));
      return;
    }

    if (!isWellFormedSecret('refresh', token)) return;
    const named = readRefreshToken(deps.key, token);
    if (!named) return;
    const hash = hashToken(token);
    const columns = {
      id: mcpGrant.id,
      workspaceId: mcpGrant.workspaceId,
      memberId: mcpGrant.memberId,
      clientId: mcpGrant.clientId,
    };
    let [found] = await deps.orm
      .select(columns)
      .from(mcpGrant)
      .where(or(eq(mcpGrant.refreshHash, hash), eq(mcpGrant.previousRefreshHash, hash)));
    if (!found && named.macValid) {
      [found] = await deps.orm.select(columns).from(mcpGrant).where(eq(mcpGrant.id, named.grantId));
    }
    if (!found || found.clientId !== clientId) return;
    const target = found;
    await deps.orm.transaction(async (tx) => {
      await lockPerson(tx, target.workspaceId, target.memberId);
      await revokeGrant(tx, {
        workspaceId: target.workspaceId,
        grantId: target.id,
        at,
        actorMemberId: null,
        reason: 'client_revoked',
      });
    });
  }

  app.post(
    '/revoke',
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
    async (c: Context) => {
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
      const token = form.get('token');
      if (token === null) return oauthError(c, 400, 'invalid_request', 'token is required.');

      const authenticated = await authenticateClient(c.req.header('authorization'), form, {
        resolveClient: deps.resolveClient,
        key: deps.key,
      });
      if (!authenticated.ok) {
        return oauthError(c, authenticated.status, authenticated.error, authenticated.description);
      }

      await revokeToken(token, authenticated.client.clientId);
      return c.body(null, 200, NO_STORE);
    },
  );

  return app;
}
