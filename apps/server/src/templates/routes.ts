// Issue templates: `GET /w/:ws/templates?teamId=` -> `{ templates }`; `POST /w/:ws/templates` -> 201 `{ template }`;
// `PATCH /w/:ws/templates/:templateId` -> `{ template }`; `DELETE /w/:ws/templates/:templateId` -> `{ id }`. Refusals are
// `{ error, message }`: 404 for a template or team the actor cannot see, 403 for one they see but may not change, 400 for a
// body that is not a template or names an id the team cannot use, 409 `template_limit` past 50 in a team, 413 for a body
// over 64 KiB, 429 `rate_limited` past 60 writes a minute by one member. Every answer is private: `Cache-Control: no-store`.

import { templateInput, templateUpdateInput } from '@torch/shared/templates';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Orm } from '../db.ts';
import { errorResponse } from '../issues/errors.ts';
import {
  actorOf,
  createMemberWriteLimit,
  NO_STORE,
  readBody,
  tooLarge,
  WRITE_WINDOW_MS,
  WRITES_PER_MINUTE,
} from '../issues/http.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';
import { createTemplate, deleteTemplate, listTemplates, updateTemplate } from './service.ts';

export type TemplateRouteDeps = { orm: Orm; auth: ActorResolver; now?: () => Date };

/** The largest body a template write takes: a name and a few fields, a description of a few pages at most. */
export const TEMPLATE_BODY_LIMIT = 64 * 1024;

export function createTemplateRoutes(deps: TemplateRouteDeps): Hono {
  const routes = new Hono();
  // One budget for everything a member writes here: creating, changing and deleting templates.
  const limited = createMemberWriteLimit({
    limit: WRITES_PER_MINUTE,
    windowMs: WRITE_WINDOW_MS,
    now: deps.now,
  });

  routes.get('/w/:workspaceId/templates', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const teamId = c.req.query('teamId');
    const result = await listTemplates(deps.orm, actor, teamId === undefined ? {} : { teamId });
    return result.ok
      ? Response.json({ templates: result.value }, { headers: NO_STORE })
      : errorResponse(result);
  });

  routes.post(
    '/w/:workspaceId/templates',
    bodyLimit({ maxSize: TEMPLATE_BODY_LIMIT, onError: tooLarge }),
    async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const tooMany = limited(actor);
      if (tooMany) return tooMany;
      const body = await readBody(c, templateInput);
      if (body instanceof Response) return body;
      const result = await createTemplate(deps.orm, actor, body.data);
      return result.ok
        ? Response.json({ template: result.value }, { status: 201, headers: NO_STORE })
        : errorResponse(result);
    },
  );

  routes.patch(
    '/w/:workspaceId/templates/:templateId',
    bodyLimit({ maxSize: TEMPLATE_BODY_LIMIT, onError: tooLarge }),
    async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const tooMany = limited(actor);
      if (tooMany) return tooMany;
      const body = await readBody(c, templateUpdateInput);
      if (body instanceof Response) return body;
      const result = await updateTemplate(deps.orm, actor, c.req.param('templateId'), body.data);
      return result.ok
        ? Response.json({ template: result.value }, { headers: NO_STORE })
        : errorResponse(result);
    },
  );

  routes.delete('/w/:workspaceId/templates/:templateId', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const tooMany = limited(actor);
    if (tooMany) return tooMany;
    const result = await deleteTemplate(deps.orm, actor, c.req.param('templateId'));
    return result.ok ? Response.json(result.value, { headers: NO_STORE }) : errorResponse(result);
  });

  return routes;
}
