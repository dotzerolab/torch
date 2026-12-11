// HTTP wrapper around the notification service, mounted under `/api`. Every route takes the session cookie only (a service
// token is no session: 401) and answers for the caller's own notifications; no answer is cached. Refusals are
// `{ error, message, details? }` like every other route.
//
//   GET  /w/:ws/notifications              -> { notifications, nextCursor }  (?unreadOnly=true, ?limit=1-100, ?cursor=)
//   GET  /w/:ws/notifications/count        -> { count }
//   POST /w/:ws/notifications/read         { ids } | { all: true } -> { updated }
//   POST /w/:ws/notifications/archive      { ids } -> { updated }
//   GET  /w/:ws/notification-preferences   -> { preferences: [{ kind, inApp, email }] }
//   PUT  /w/:ws/notification-preferences   { preferences: [{ kind, inApp, email }] } -> { preferences }
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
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
import {
  archive,
  getPreferences,
  listNotifications,
  MAX_IDS,
  markAllRead,
  markRead,
  setPreferences,
  unreadCount,
} from './service.ts';

export type NotificationRouteDeps = { orm: Orm; auth: ActorResolver; now?: () => Date };

const SMALL_BODY_LIMIT = 16 * 1024;

const id = z.guid().toLowerCase();
const idsInput = z.strictObject({ ids: z.array(id).min(1).max(MAX_IDS) });
const readInput = z.union([idsInput, z.strictObject({ all: z.literal(true) })]);
const preferencesInput = z.strictObject({
  preferences: z
    .array(
      z.strictObject({ kind: z.string().min(1).max(64), inApp: z.boolean(), email: z.boolean() }),
    )
    .max(50),
});

/** The parsed body, typed by `schema`, or the 400 response. */
const readJson = <S extends z.ZodType>(
  c: { req: { json(): Promise<unknown> } },
  schema: S,
): Promise<{ data: z.output<S> } | Response> =>
  readBody(c, schema) as Promise<{ data: z.output<S> } | Response>;

const ok = (body: unknown) => Response.json(body, { status: 200, headers: NO_STORE });

export function createNotificationRoutes(deps: NotificationRouteDeps): Hono {
  const routes = new Hono();
  const limited = createMemberWriteLimit({
    limit: WRITES_PER_MINUTE,
    windowMs: WRITE_WINDOW_MS,
    now: deps.now,
  });
  const small = bodyLimit({ maxSize: SMALL_BODY_LIMIT, onError: tooLarge });
  const base = '/w/:workspaceId/notifications';
  const preferences = '/w/:workspaceId/notification-preferences';

  routes.get(base, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const unread = c.req.query('unreadOnly');
    if (unread !== undefined && unread !== 'true' && unread !== 'false') {
      return errorResponse({
        code: 'invalid_input',
        status: 400,
        message: 'unreadOnly must be true or false.',
      });
    }
    const limit = c.req.query('limit');
    const cursor = c.req.query('cursor');
    const result = await listNotifications(deps.orm, actor, {
      unreadOnly: unread === 'true',
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit: /^\d+$/.test(limit) ? Number(limit) : Number.NaN }),
    });
    return result.ok ? ok(result.value) : errorResponse(result);
  });

  routes.get(`${base}/count`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await unreadCount(deps.orm, actor);
    return result.ok ? ok({ count: result.value }) : errorResponse(result);
  });

  routes.post(`${base}/read`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const body = await readJson(c, readInput);
    if (body instanceof Response) return body;
    const result =
      'all' in body.data
        ? await markAllRead(deps.orm, actor)
        : await markRead(deps.orm, actor, body.data.ids);
    return result.ok ? ok(result.value) : errorResponse(result);
  });

  routes.post(`${base}/archive`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const body = await readJson(c, idsInput);
    if (body instanceof Response) return body;
    const result = await archive(deps.orm, actor, body.data.ids);
    return result.ok ? ok(result.value) : errorResponse(result);
  });

  routes.get(preferences, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await getPreferences(deps.orm, actor);
    return result.ok ? ok({ preferences: result.value }) : errorResponse(result);
  });

  routes.put(preferences, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const body = await readJson(c, preferencesInput);
    if (body instanceof Response) return body;
    const result = await setPreferences(deps.orm, actor, body.data.preferences);
    return result.ok ? ok({ preferences: result.value }) : errorResponse(result);
  });

  return routes;
}
