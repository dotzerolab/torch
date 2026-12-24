// HTTP wrapper around the personal token services. Mounted under `/api`; every route is `/w/:workspaceId/...`,
// authenticated by the session cookie and guarded against cross-site writes like every other settings route. No
// bearer token reaches them: the cookie API ignores `Authorization`, so a token cannot make or revoke tokens.
//
// Every answer, a refusal too, is `Cache-Control: no-store` (`respond` and `adminFailure` set it): the answer that
// makes a token carries its secret, once, and a proxy must never keep it.
import { createPersonalTokenInput } from '@torch/shared/mcp-access';
import { OFFERED_SCOPES } from '@torch/shared/mcp-scopes';
import { Hono } from 'hono';
import type { Orm } from '../db.ts';
import { listMcpCalls } from '../mcp/calls.ts';
import type { McpConfig } from '../oauth/config.ts';
import { oauthUrls } from '../oauth/urls.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';
import {
  actorOfRequest,
  adminFailure,
  invalidInput,
  readJson,
  respond,
} from '../util/admin-http.ts';
import { revokeConnection } from './connections.ts';
import { createPersonalToken, listMcpAccess, revokePersonalToken } from './personal.ts';

export type McpAccessRouteDeps = {
  orm: Orm;
  auth: ActorResolver;
  now?: () => Date;
  /** What `GET /status` reports: the operator's MCP settings and the public address of the instance. */
  mcp?: { config: McpConfig; appUrl: string };
};

/**
 * `GET /w/:ws/mcp/access` (`?all=1` for every member's, `?member=<id>` for one member's, owners and admins; the rules and
 * refusals of `?member=` are those of `/calls?member=`) -> `{ tokens, connections }`;
 * `POST /w/:ws/mcp/tokens` `{ name, scopes, expiresInDays? }` -> 201 `{ token, secret }`;
 * `DELETE /w/:ws/mcp/tokens/:tokenId` -> 204;
 * `GET /w/:ws/mcp/calls?member=&cursor=&limit=` -> `{ items, nextCursor }`;
 * `DELETE /w/:ws/mcp/connections/:connectionId` -> 204 (ends a connection and its tokens);
 * `GET /w/:ws/mcp/status` -> `{ enabled, oauth, url, offeredScopes }` for the settings page.
 * Refusals are `{ error, message }`.
 */
export function createMcpAccessRoutes(deps: McpAccessRouteDeps): Hono {
  const routes = new Hono();
  const base = '/w/:workspaceId/mcp';
  const env = { now: deps.now };

  routes.get(`${base}/access`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return respond(
      await listMcpAccess(
        deps.orm,
        actor,
        { all: c.req.query('all') === '1', memberId: c.req.query('member') },
        env,
      ),
      (value) => value,
    );
  });

  routes.post(`${base}/tokens`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const json = await readJson(c);
    if (!json) return adminFailure('invalid_input', 400);
    // Validated here for the message of the first problem; the service validates again, whoever calls it.
    const input = createPersonalTokenInput.safeParse(json.body);
    if (!input.success) return invalidInput(input.error.issues);
    return respond(
      await createPersonalToken(deps.orm, actor, json.body, env),
      (value) => value,
      201,
    );
  });

  routes.delete(`${base}/tokens/:tokenId`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await revokePersonalToken(deps.orm, actor, c.req.param('tokenId'), env);
    if (!result.ok) return adminFailure(result.code, result.status);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  });

  // The call history (metadata only): the actor's own, or `?member=` for an owner or admin; pages of `limit` (1-100).
  routes.get(`${base}/calls`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const limit = c.req.query('limit');
    return respond(
      await listMcpCalls(deps.orm, actor, {
        memberId: c.req.query('member'),
        cursor: c.req.query('cursor'),
        ...(limit === undefined ? {} : { limit: /^\d+$/.test(limit) ? Number(limit) : Number.NaN }),
      }),
      (value) => value,
    );
  });

  routes.delete(`${base}/connections/:connectionId`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await revokeConnection(deps.orm, actor, c.req.param('connectionId'), env);
    if (!result.ok) return adminFailure(result.code, result.status);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  });

  routes.get(`${base}/status`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const config = deps.mcp?.config;
    // OAuth needs the key: without it `/oauth/*` is off, and personal tokens are all that works.
    const enabled = config?.enabled ?? true;
    const oauth = enabled && (config?.signingKey ?? null) !== null;
    const url = deps.mcp ? oauthUrls(deps.mcp.appUrl).resource : '';
    return Response.json(
      { enabled, oauth, url, offeredScopes: [...OFFERED_SCOPES] },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  });

  return routes;
}
