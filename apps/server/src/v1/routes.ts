// The /api/v1 sub-app: the transport for integrators holding a service token. It authenticates from
// `Authorization: Bearer` only, applies the per-token limit and the body limits, and answers every refusal in the one
// envelope. It never receives the session resolver (`AppDeps.auth`): a cookie is not a credential here, and no cookie
// route reads `Authorization`.
//
// Middleware order: authenticate (401), rate limit (429), body limit (413), route; whatever matches no route is
// the envelope 404 (an unsupported method too: a client cannot tell "no such route" from "not for you").
import { member, serviceToken, team } from '@torch/shared/db/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Orm } from '../db.ts';
import { ISSUE_BODY_LIMIT } from '../issues/routes.ts';
import { createServiceTokenAuth, type ServiceCaller } from './auth.ts';
import { v1Error, v1NotFound, v1OnError, v1TooLarge } from './envelope.ts';
import { createTokenRateLimit } from './rate-limit.ts';

export const V1_PREFIX = '/api/v1';

/** True for `/api/v1` and everything below it: the paths the cookie guards (CSRF, session refresh, body limit) leave alone. */
export const isV1Path = (path: string): boolean =>
  path === V1_PREFIX || path.startsWith(`${V1_PREFIX}/`);

/** Every v1 body is a few short fields, except an issue write, which carries the same texts as the session API. */
const V1_BODY_LIMIT = 16 * 1024;
const ISSUE_WRITE_PATH = /^\/api\/v1\/issues(\/|$)/;

export type V1Env = { Variables: { caller: ServiceCaller } };

export function createV1Routes(deps: { orm: Orm; now?: () => Date }): Hono<V1Env> {
  const routes = new Hono<V1Env>();
  const auth = createServiceTokenAuth({ orm: deps.orm, now: deps.now });
  const limit = createTokenRateLimit();

  routes.onError((error) => v1OnError(error));

  routes.use('*', async (c, next) => {
    const caller = await auth.authenticate(c.req.raw);
    if (!caller) return v1Error('unauthenticated', 401);
    const limited = limit(caller);
    if (limited) return limited;
    c.set('caller', caller);
    return next();
  });

  const small = bodyLimit({ maxSize: V1_BODY_LIMIT, onError: () => v1TooLarge() });
  const issueWrite = bodyLimit({ maxSize: ISSUE_BODY_LIMIT, onError: () => v1TooLarge() });
  const limitBody: MiddlewareHandler = (c, next) =>
    (c.req.method === 'POST' || c.req.method === 'PATCH') && ISSUE_WRITE_PATH.test(c.req.path)
      ? issueWrite(c, next)
      : small(c, next);
  routes.use('*', limitBody);

  // Who the token is: the account, the teams it is listed in and the token itself. Never the hash.
  routes.get('/me', async (c) => {
    const { actor, accountId, tokenId, rateLimitPerMinute } = c.get('caller');
    const teamIds = [...actor.teamIds];
    const [[account], teams, [token]] = await Promise.all([
      deps.orm
        .select({ id: member.id, name: member.name, handle: member.handle })
        .from(member)
        .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, accountId))),
      teamIds.length === 0
        ? Promise.resolve([])
        : deps.orm
            .select({ id: team.id, key: team.key, name: team.name, private: team.private })
            .from(team)
            .where(and(eq(team.workspaceId, actor.workspaceId), inArray(team.id, teamIds)))
            .orderBy(asc(team.key)),
      deps.orm
        .select({ id: serviceToken.id, name: serviceToken.name })
        .from(serviceToken)
        .where(eq(serviceToken.id, tokenId)),
    ]);
    if (!account || !token) return v1Error('unauthenticated', 401);
    return c.json(
      {
        account,
        workspaceId: actor.workspaceId,
        teams,
        token: { id: token.id, name: token.name, rateLimitPerMinute },
      },
      200,
      { 'Cache-Control': 'no-store' },
    );
  });

  routes.all('*', () => v1NotFound());
  routes.notFound(() => v1NotFound());
  return routes;
}
