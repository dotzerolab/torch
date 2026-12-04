// HTTP wrapper around the service account services (owners and admins). Mounted under `/api`; every route is
// `/w/:workspaceId/...`, authenticated by the session cookie and guarded against cross-site writes like every other
// admin route. A service token cannot call them: the cookie API ignores `Authorization`.
//
// Every answer, a refusal too, is `Cache-Control: no-store` (`respond` and `adminFailure` set it): the answer that
// makes a token carries its secret, once.
import {
  serviceAccountCreateInput,
  serviceAccountTeamsInput,
  serviceTokenCreateInput,
} from '@torch/shared/mutations/admin';
import { Hono } from 'hono';
import type { Orm } from '../db.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';
import {
  actorOfRequest,
  adminFailure,
  invalidInput,
  readJson,
  respond,
} from '../util/admin-http.ts';
import {
  createServiceAccount,
  createServiceToken,
  deactivateServiceAccount,
  listServiceAccounts,
  revokeServiceToken,
  setServiceAccountTeams,
} from './service.ts';

export type ServiceAccountRouteDeps = { orm: Orm; auth: ActorResolver };

/**
 * `GET /w/:ws/service-accounts` -> `{ accounts }`;
 * `POST /w/:ws/service-accounts` `{ name, teamIds }` -> 201 `{ account }`;
 * `PUT /w/:ws/service-accounts/:id/teams` `{ teamIds }` -> `{ account }`;
 * `POST /w/:ws/service-accounts/:id/tokens` `{ name, rateLimitPerMinute? }` -> 201 `{ token, secret }`;
 * `DELETE /w/:ws/service-accounts/:id/tokens/:tokenId` -> `{ token }`;
 * `POST /w/:ws/service-accounts/:id/deactivate` -> `{ account }`. Refusals are `{ error, message }`.
 */
export function createServiceAccountRoutes(deps: ServiceAccountRouteDeps): Hono {
  const routes = new Hono();
  const base = '/w/:workspaceId/service-accounts';

  routes.get(base, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return respond(await listServiceAccounts(deps.orm, actor), (accounts) => ({ accounts }));
  });

  routes.post(base, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const json = await readJson(c);
    if (!json) return adminFailure('invalid_input', 400);
    const input = serviceAccountCreateInput.safeParse(json.body);
    if (!input.success) return invalidInput(input.error.issues);
    return respond(await createServiceAccount(deps.orm, actor, input.data), (value) => value, 201);
  });

  routes.put(`${base}/:accountId/teams`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const json = await readJson(c);
    if (!json) return adminFailure('invalid_input', 400);
    const input = serviceAccountTeamsInput.safeParse(json.body);
    if (!input.success) return invalidInput(input.error.issues);
    return respond(
      await setServiceAccountTeams(deps.orm, actor, c.req.param('accountId'), input.data.teamIds),
      (value) => value,
    );
  });

  routes.post(`${base}/:accountId/tokens`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const json = await readJson(c);
    if (!json) return adminFailure('invalid_input', 400);
    const input = serviceTokenCreateInput.safeParse(json.body);
    if (!input.success) return invalidInput(input.error.issues);
    return respond(
      await createServiceToken(deps.orm, actor, c.req.param('accountId'), input.data),
      (value) => value,
      201,
    );
  });

  routes.delete(`${base}/:accountId/tokens/:tokenId`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return respond(
      await revokeServiceToken(deps.orm, actor, c.req.param('accountId'), c.req.param('tokenId')),
      (value) => value,
    );
  });

  routes.post(`${base}/:accountId/deactivate`, async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return respond(
      await deactivateServiceAccount(deps.orm, actor, c.req.param('accountId')),
      (value) => value,
    );
  });

  return routes;
}
