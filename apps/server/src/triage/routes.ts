// The triage queue: routes are added here as the feature arrives; `planning/routes.ts` mounts this router under `/api`.
import { Hono } from 'hono';
import type { PlanningRouteDeps } from '../planning/deps.ts';

export function createTriageRoutes(_deps: PlanningRouteDeps): Hono {
  return new Hono();
}
