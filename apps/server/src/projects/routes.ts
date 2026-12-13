// Projects, milestones and updates: routes are added here as the feature arrives; `planning/routes.ts` mounts this router under `/api`.
//
//   GET /w/:ws/projects/:projectId/documents -> { documents }  (no bodies; ?includeArchived=true; only the documents of teams the
//   caller sees; 404 for a project they do not see)
import { Hono } from 'hono';
import { listProjectDocuments } from '../documents/service.ts';
import { errorResponse } from '../issues/errors.ts';
import { actorOf, NO_STORE } from '../issues/http.ts';
import type { PlanningRouteDeps } from '../planning/deps.ts';

export function createProjectRoutes(deps: PlanningRouteDeps): Hono {
  const routes = new Hono();

  routes.get('/w/:workspaceId/projects/:projectId/documents', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await listProjectDocuments(deps.orm, actor, c.req.param('projectId'), {
      includeArchived: c.req.query('includeArchived') === 'true',
    });
    return result.ok
      ? Response.json({ documents: result.value }, { headers: NO_STORE })
      : errorResponse(result);
  });

  return routes;
}
