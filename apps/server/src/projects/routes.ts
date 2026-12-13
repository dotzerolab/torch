// HTTP wrapper around the project functions, mounted under `/api` by `planning/routes.ts`. Every route is `/w/:workspaceId/...`
// and answers for the actor of that workspace (a session; a service token is not accepted here). Refusals are
// `{ error, message, details? }` (see issues/errors.ts), and no answer is cached: it is one person's view of the data.
// A project the caller does not see is 404 on every route, its milestones, updates and documents included.
//
//   GET    /w/:ws/projects                          -> { projects, nextCursor }  (?status, ?leadId, ?teamId, ?text, ?includeArchived, ?limit 1-200, ?cursor)
//   POST   /w/:ws/projects                          -> 201 { project, txid }     body { name, teamIds, ... }
//   GET    /w/:ws/projects/:projectId               -> { project }               (with its content)
//   PATCH  /w/:ws/projects/:projectId               -> { txid }                  body { name?, icon?, summary?, content?, leadId?, status?, startDate?, targetDate? }
//   POST   /w/:ws/projects/:projectId/archive|unarchive -> { txid }
//   PUT    /w/:ws/projects/:projectId/teams/:teamId -> { txid }                  (409 `team_in_use` and 422 on DELETE, see docs/api/projects.md)
//   DELETE /w/:ws/projects/:projectId/teams/:teamId -> { txid }
//   PUT    /w/:ws/projects/:projectId/members       -> { txid }                  body { memberIds }
//   GET    /w/:ws/projects/:projectId/milestones    -> { milestones }
//   POST   /w/:ws/projects/:projectId/milestones    -> 201 { milestone, txid }   body { name, description?, targetDate? }
//   PUT    /w/:ws/projects/:projectId/milestones/order -> { txid }               body { milestoneIds }
//   PATCH  /w/:ws/milestones/:milestoneId           -> { txid }
//   DELETE /w/:ws/milestones/:milestoneId           -> { txid }
//   GET    /w/:ws/projects/:projectId/updates       -> { updates, nextCursor }   (?limit 1-100, ?cursor)
//   POST   /w/:ws/projects/:projectId/updates       -> 201 { update, txid }      body { health, body }
//   PATCH  /w/:ws/project-updates/:updateId         -> { txid }                  body { health?, body? }
//   DELETE /w/:ws/project-updates/:updateId         -> { txid }
//   GET    /w/:ws/projects/:projectId/documents     -> { documents }             (no bodies; ?includeArchived=true; only the teams the caller sees)
//
// Every write takes an `Idempotency-Key` header and counts toward one budget per person: 60 writes a minute, shared with the
// initiative routes (429 `rate_limited` with `Retry-After`).

import { projectStatus } from '@torch/shared/db/schema';
import {
  milestoneCreateInput,
  milestoneOrderInput,
  milestoneUpdateInput,
  projectCreateInput,
  projectMembersInput,
  projectUpdateEditInput,
  projectUpdateInput,
  projectUpdatePostInput,
} from '@torch/shared/planning/projects';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { listProjectDocuments } from '../documents/service.ts';
import { errorResponse } from '../issues/errors.ts';
import {
  actorOf,
  changeResponse,
  createMemberWriteLimit,
  idempotencyKeyOf,
  NO_STORE,
  readBody,
  tooLarge,
  WRITE_WINDOW_MS,
  WRITES_PER_MINUTE,
} from '../issues/http.ts';
import type { PlanningRouteDeps } from '../planning/deps.ts';
import {
  createMilestone,
  deleteMilestone,
  listMilestones,
  reorderMilestones,
  updateMilestone,
} from './milestones.ts';
import {
  addProjectTeam,
  archiveProject,
  createProject,
  getProject,
  listProjects,
  removeProjectTeam,
  setProjectMembers,
  unarchiveProject,
  updateProject,
} from './service.ts';
import { deleteUpdate, editUpdate, listUpdates, postUpdate } from './updates.ts';

/** The largest body a project write takes: 100,000 characters of content, with room for JSON escapes and the other fields. */
export const PROJECT_BODY_LIMIT = 512 * 1024;
const SMALL_BODY_LIMIT = 16 * 1024;

// One budget for the project and the initiative routes of one app: both ask for the limiter of the deps they were given.
const limits = new WeakMap<object, ReturnType<typeof createMemberWriteLimit>>();
export function planningWriteLimit(
  deps: PlanningRouteDeps,
): ReturnType<typeof createMemberWriteLimit> {
  let limit = limits.get(deps);
  if (!limit) {
    limit = createMemberWriteLimit({
      limit: WRITES_PER_MINUTE,
      windowMs: WRITE_WINDOW_MS,
      now: deps.now,
    });
    limits.set(deps, limit);
  }
  return limit;
}

const invalid = (message: string) => errorResponse({ code: 'invalid_input', status: 400, message });

/** A whole number from a query string, or the 400 to send. */
function intQuery(raw: string | undefined, name: string): number | undefined | Response {
  if (raw === undefined) return undefined;
  if (!/^\d{1,6}$/.test(raw)) return invalid(`${name} must be a whole number.`);
  return Number(raw);
}

export function createProjectRoutes(deps: PlanningRouteDeps): Hono {
  const routes = new Hono();
  const limited = planningWriteLimit(deps);
  const writes = bodyLimit({ maxSize: PROJECT_BODY_LIMIT, onError: tooLarge });
  const small = bodyLimit({ maxSize: SMALL_BODY_LIMIT, onError: tooLarge });
  const base = '/w/:workspaceId';

  // ---- projects ----

  routes.get(`${base}/projects`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const status = c.req.query('status');
    if (status !== undefined && !(projectStatus.enumValues as readonly string[]).includes(status)) {
      return invalid(`status must be one of ${projectStatus.enumValues.join(', ')}.`);
    }
    const limit = intQuery(c.req.query('limit'), 'limit');
    if (limit instanceof Response) return limit;
    const result = await listProjects(deps.orm, actor, {
      ...(status ? { status: status as (typeof projectStatus.enumValues)[number] } : {}),
      ...(c.req.query('leadId') ? { leadId: c.req.query('leadId') as string } : {}),
      ...(c.req.query('teamId') ? { teamId: c.req.query('teamId') as string } : {}),
      ...(c.req.query('text') ? { text: c.req.query('text') as string } : {}),
      ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') as string } : {}),
      ...(limit === undefined ? {} : { limit }),
      includeArchived: c.req.query('includeArchived') === 'true',
    });
    return result.ok ? Response.json(result.value, { headers: NO_STORE }) : errorResponse(result);
  });

  routes.post(`${base}/projects`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, projectCreateInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await createProject(deps.orm, actor, body.data, { idempotencyKey: key }),
      201,
      'project',
    );
  });

  routes.get(`${base}/projects/:projectId`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await getProject(deps.orm, actor, c.req.param('projectId'));
    return result.ok
      ? Response.json({ project: result.value }, { headers: NO_STORE })
      : errorResponse(result);
  });

  routes.patch(`${base}/projects/:projectId`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, projectUpdateInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await updateProject(deps.orm, actor, c.req.param('projectId'), body.data, {
        idempotencyKey: key,
      }),
      200,
    );
  });

  for (const [path, archive] of [
    ['archive', archiveProject],
    ['unarchive', unarchiveProject],
  ] as const) {
    routes.post(`${base}/projects/:projectId/${path}`, small, async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const slowDown = limited(actor);
      if (slowDown) return slowDown;
      const key = idempotencyKeyOf(c);
      if (key instanceof Response) return key;
      return changeResponse(
        await archive(deps.orm, actor, c.req.param('projectId'), { idempotencyKey: key }),
        200,
      );
    });
  }

  for (const [method, change] of [
    ['put', addProjectTeam],
    ['delete', removeProjectTeam],
  ] as const) {
    routes[method](`${base}/projects/:projectId/teams/:teamId`, small, async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const slowDown = limited(actor);
      if (slowDown) return slowDown;
      const key = idempotencyKeyOf(c);
      if (key instanceof Response) return key;
      return changeResponse(
        await change(deps.orm, actor, c.req.param('projectId'), c.req.param('teamId'), {
          idempotencyKey: key,
        }),
        200,
      );
    });
  }

  routes.put(`${base}/projects/:projectId/members`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, projectMembersInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await setProjectMembers(
        deps.orm,
        actor,
        c.req.param('projectId'),
        (body.data as { memberIds: string[] }).memberIds,
        {
          idempotencyKey: key,
        },
      ),
      200,
    );
  });

  // ---- milestones ----

  routes.get(`${base}/projects/:projectId/milestones`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await listMilestones(deps.orm, actor, c.req.param('projectId'));
    return result.ok
      ? Response.json({ milestones: result.value }, { headers: NO_STORE })
      : errorResponse(result);
  });

  routes.post(`${base}/projects/:projectId/milestones`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, milestoneCreateInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await createMilestone(deps.orm, actor, c.req.param('projectId'), body.data, {
        idempotencyKey: key,
      }),
      201,
      'milestone',
    );
  });

  routes.put(`${base}/projects/:projectId/milestones/order`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, milestoneOrderInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await reorderMilestones(
        deps.orm,
        actor,
        c.req.param('projectId'),
        (body.data as { milestoneIds: string[] }).milestoneIds,
        {
          idempotencyKey: key,
        },
      ),
      200,
    );
  });

  routes.patch(`${base}/milestones/:milestoneId`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, milestoneUpdateInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await updateMilestone(deps.orm, actor, c.req.param('milestoneId'), body.data, {
        idempotencyKey: key,
      }),
      200,
    );
  });

  routes.delete(`${base}/milestones/:milestoneId`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    return changeResponse(
      await deleteMilestone(deps.orm, actor, c.req.param('milestoneId'), { idempotencyKey: key }),
      200,
    );
  });

  // ---- updates ----

  routes.get(`${base}/projects/:projectId/updates`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const limit = intQuery(c.req.query('limit'), 'limit');
    if (limit instanceof Response) return limit;
    const result = await listUpdates(deps.orm, actor, c.req.param('projectId'), {
      ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') as string } : {}),
      ...(limit === undefined ? {} : { limit }),
    });
    return result.ok ? Response.json(result.value, { headers: NO_STORE }) : errorResponse(result);
  });

  routes.post(`${base}/projects/:projectId/updates`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, projectUpdatePostInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await postUpdate(deps.orm, actor, c.req.param('projectId'), body.data, {
        idempotencyKey: key,
      }),
      201,
      'update',
    );
  });

  routes.patch(`${base}/project-updates/:updateId`, writes, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    const body = await readBody(c, projectUpdateEditInput);
    if (body instanceof Response) return body;
    return changeResponse(
      await editUpdate(deps.orm, actor, c.req.param('updateId'), body.data, {
        idempotencyKey: key,
      }),
      200,
    );
  });

  routes.delete(`${base}/project-updates/:updateId`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const key = idempotencyKeyOf(c);
    if (key instanceof Response) return key;
    return changeResponse(
      await deleteUpdate(deps.orm, actor, c.req.param('updateId'), { idempotencyKey: key }),
      200,
    );
  });

  // ---- documents ----

  routes.get(`${base}/projects/:projectId/documents`, async (c) => {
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
