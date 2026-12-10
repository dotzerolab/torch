// The planning routes, mounted once from app.ts: the team settings and one router each for cycles, projects (with
// milestones and updates), initiatives and triage. A later slice adds its routes to its own router and never to this file.
// Settings: `GET /w/:ws/teams/:teamId/settings` -> `{ settings }` (anyone who sees the team);
// `PATCH /w/:ws/teams/:teamId/settings` `{ ...some settings }` -> `{ txid }` (owner or admin who sees the team).
// Refusals are `{ error, message }`: 400 bad body, 401, 403, 404 for a team the actor cannot see, 422 `invalid_timezone`.
import { teamSettingsInput } from '@torch/shared/planning/team-settings';
import { Hono } from 'hono';
import { createCycleRoutes } from '../cycles/routes.ts';
import { createInitiativeRoutes } from '../initiatives/routes.ts';
import { createProjectRoutes } from '../projects/routes.ts';
import { getTeamSettings, updateTeamSettings } from '../teams/settings.ts';
import { createTriageRoutes } from '../triage/routes.ts';
import {
  actorOfRequest,
  adminFailure,
  invalidInput,
  readJson,
  respond,
} from '../util/admin-http.ts';
import type { PlanningRouteDeps } from './deps.ts';

export type { PlanningRouteDeps } from './deps.ts';

export function createPlanningRoutes(deps: PlanningRouteDeps): Hono {
  const routes = new Hono();

  routes.get('/w/:workspaceId/teams/:teamId/settings', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return respond(await getTeamSettings(deps.orm, actor, c.req.param('teamId')), (settings) => ({
      settings,
    }));
  });

  routes.patch('/w/:workspaceId/teams/:teamId/settings', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const json = await readJson(c);
    if (!json) return adminFailure('invalid_input', 400);
    const input = teamSettingsInput.safeParse(json.body);
    if (!input.success) return invalidInput(input.error.issues);
    return respond(
      await updateTeamSettings(deps.orm, actor, c.req.param('teamId'), input.data),
      (value) => value,
    );
  });

  routes.route('/', createCycleRoutes(deps));
  routes.route('/', createProjectRoutes(deps));
  routes.route('/', createInitiativeRoutes(deps));
  routes.route('/', createTriageRoutes(deps));
  return routes;
}
