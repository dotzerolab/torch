// Saved views: `GET /w/:ws/views?teamId=` -> `{ views }`; `POST /w/:ws/views` -> 201 `{ view }`; `PATCH /w/:ws/views/:id` ->
// `{ view }`; `DELETE /w/:ws/views/:id` -> `{ id }`. Refusals are `{ error, message }`: 404 for a view or team the actor cannot
// see, 403 for one they see but may not change, 400 for a body that is not a saved view.
import { savedViewInput, savedViewUpdateInput } from '@torch/shared/views';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Orm } from '../db.ts';
import { errorResponse } from '../issues/errors.ts';
import { actorOf, NO_STORE, readBody, tooLarge } from '../issues/http.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';
import { createView, deleteView, listViews, updateView } from './service.ts';

export type ViewRouteDeps = { orm: Orm; auth: ActorResolver };

const LIMIT = 16 * 1024;

export function createViewRoutes(deps: ViewRouteDeps): Hono {
  const routes = new Hono();

  routes.get('/w/:workspaceId/views', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const teamId = c.req.query('teamId');
    const result = await listViews(deps.orm, actor, teamId === undefined ? {} : { teamId });
    return result.ok
      ? Response.json({ views: result.value }, { headers: NO_STORE })
      : errorResponse(result);
  });

  routes.post(
    '/w/:workspaceId/views',
    bodyLimit({ maxSize: LIMIT, onError: tooLarge }),
    async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const body = await readBody(c, savedViewInput);
      if (body instanceof Response) return body;
      const result = await createView(deps.orm, actor, body.data);
      return result.ok
        ? Response.json({ view: result.value }, { status: 201, headers: NO_STORE })
        : errorResponse(result);
    },
  );

  routes.patch(
    '/w/:workspaceId/views/:viewId',
    bodyLimit({ maxSize: LIMIT, onError: tooLarge }),
    async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const body = await readBody(c, savedViewUpdateInput);
      if (body instanceof Response) return body;
      const result = await updateView(deps.orm, actor, c.req.param('viewId'), body.data);
      return result.ok
        ? Response.json({ view: result.value }, { headers: NO_STORE })
        : errorResponse(result);
    },
  );

  routes.delete('/w/:workspaceId/views/:viewId', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await deleteView(deps.orm, actor, c.req.param('viewId'));
    return result.ok ? Response.json(result.value, { headers: NO_STORE }) : errorResponse(result);
  });

  return routes;
}
