// HTTP wrapper around the initiative functions, mounted under `/api` by `planning/routes.ts`. Every route is `/w/:workspaceId/...`
// and answers for the actor of that workspace. A guest gets 403 on every one of them. Refusals are `{ error, message, details? }`.
//
//   GET    /w/:ws/initiatives                         -> { initiatives }  (?includeArchived=true; each with the ids of the projects the caller sees and a rollup over them)
//   POST   /w/:ws/initiatives                         -> 201 { initiative, txid }   body { name, description?, ownerId?, targetDate? }
//   GET    /w/:ws/initiatives/:initiativeId           -> { initiative }   (with the projects the caller sees)
//   PATCH  /w/:ws/initiatives/:initiativeId           -> { txid }
//   PUT    /w/:ws/initiatives/:initiativeId/projects  -> { txid }         body { projectIds }
//   POST   /w/:ws/initiatives/:initiativeId/archive|unarchive -> { txid }
//
// Every write takes an `Idempotency-Key` header and shares the 60-a-minute budget of the project routes.
import {
  initiativeCreateInput,
  initiativeProjectsInput,
  initiativeUpdateInput,
} from '@torch/shared/planning/projects';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { errorResponse } from '../issues/errors.ts';
import {
  actorOf,
  changeResponse,
  idempotencyKeyOf,
  NO_STORE,
  readBody,
  tooLarge,
} from '../issues/http.ts';
import type { PlanningRouteDeps } from '../planning/deps.ts';
import { planningWriteLimit } from '../projects/routes.ts';
import {
  archiveInitiative,
  createInitiative,
  getInitiative,
  listInitiatives,
  setInitiativeProjects,
  unarchiveInitiative,
  updateInitiative,
} from './service.ts';

const WRITE_BODY_LIMIT = 128 * 1024;
const SMALL_BODY_LIMIT = 16 * 1024;

export function createInitiativeRoutes(deps: PlanningRouteDeps): Hono {
  const routes = new Hono();
  const limited = planningWriteLimit(deps);
  const writes = bodyLimit({ maxSize: WRITE_BODY_LIMIT, onError: tooLarge });
  const small = bodyLimit({ maxSize: SMALL_BODY_LIMIT, onError: tooLarge });
  const base = '/w/:workspaceId/initiatives';

  routes.get(base, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await listInitiatives(deps.orm, actor, {
      includeArchived: c.req.query('includeArchived') === 'true',
    });
    return result.ok ? Response.json(result.value, { headers: NO_STORE }) : errorResponse(result);
  });

  routes.post(base, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, initiativeCreateInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await createInitiative(deps.orm, actor, body.data, { idempotencyKey: key }),
      201,
      'initiative',
    );
  });

  routes.get(`${base}/:initiativeId`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await getInitiative(deps.orm, actor, c.req.param('initiativeId'));
    return result.ok
      ? Response.json({ initiative: result.value }, { headers: NO_STORE })
      : errorResponse(result);
  });

  routes.patch(`${base}/:initiativeId`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, initiativeUpdateInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await updateInitiative(deps.orm, actor, c.req.param('initiativeId'), body.data, {
        idempotencyKey: key,
      }),
      200,
    );
  });

  routes.put(`${base}/:initiativeId/projects`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, initiativeProjectsInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await setInitiativeProjects(
        deps.orm,
        actor,
        c.req.param('initiativeId'),
        (body.data as { projectIds: string[] }).projectIds,
        { idempotencyKey: key },
      ),
      200,
    );
  });

  for (const [path, archive] of [
    ['archive', archiveInitiative],
    ['unarchive', unarchiveInitiative],
  ] as const) {
    routes.post(`${base}/:initiativeId/${path}`, small, async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const slowDown = limited(actor);
      if (slowDown) return slowDown;
      const key = idempotencyKeyOf(c);
      if (key instanceof Response) return key;
      return changeResponse(
        await archive(deps.orm, actor, c.req.param('initiativeId'), { idempotencyKey: key }),
        200,
      );
    });
  }

  return routes;
}
