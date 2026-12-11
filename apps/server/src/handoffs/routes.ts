// HTTP wrapper around the handoff services, mounted under `/api`. Every route is `/w/:workspaceId/handoffs...`, takes the
// session cookie only (a service token is no session: 401), and answers for the actor of that workspace. Refusals are
// `{ error, message, details? }`, no answer is cached, and a handoff the caller is not a party to is 404 for every role.
//
//   POST /w/:ws/handoffs                  -> 201 { handoff } (header Idempotency-Key, required; a replay adds
//                                            `Idempotent-Replayed: true`)
//   GET  /w/:ws/handoffs/inbox            -> { handoffs, nextCursor } (?includeClosed=true, ?limit=1-100, ?cursor=)
//   GET  /w/:ws/handoffs/sent             -> { handoffs, nextCursor }
//   GET  /w/:ws/handoffs/:id              -> { handoff }
//   POST /w/:ws/handoffs/:id/take         -> { handoff } (marks it downloaded for the caller, once)
//   GET  /w/:ws/handoffs/:id/thread       -> { handoffs }
//   POST /w/:ws/handoffs/:id/status       { status: downloaded | working | done } -> { recipient }
//   POST /w/:ws/handoffs/:id/nudge        { recipientId? } -> { nudged, skipped } (429 nudge_too_soon + Retry-After)
//   POST /w/:ws/handoffs/:id/cancel       -> { id }
//   POST /w/:ws/handoffs/:id/close        { recipientIds? } -> { closed }
//   POST /w/:ws/handoffs/:id/undo         -> { id } (inside the 60-second window; 409 already_released after)
import { sendHandoffInput } from '@torch/shared/handoff';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Orm } from '../db.ts';
import type { FileStorage } from '../files/storage.ts';
import { errorResponse, type IssueApiError } from '../issues/errors.ts';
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
import type { HandoffLimits } from './files/limits.ts';
import { nudgeHandoff } from './nudge.ts';
import {
  getHandoff,
  getThread,
  listInbox,
  listSent,
  type PageOptions,
  takeHandoff,
} from './query.ts';
import { sendHandoff, undoSend } from './send.ts';
import { cancelHandoff, closeFor, setRecipientStatus } from './status.ts';

export type HandoffRouteDeps = {
  orm: Orm;
  auth: ActorResolver;
  now?: () => Date;
  /** Object storage: a cancel or an undo removes the files of the handoff from it. */
  files?: FileStorage;
  /** Size limits of the files a send attaches. */
  limits?: HandoffLimits;
};

/**
 * The largest body a send takes: 100,000 characters of up to four bytes each, with room for the escapes and the other
 * fields, so the limit that counts is the one on characters, not on bytes.
 */
export const SEND_BODY_LIMIT = 512 * 1024;
const SMALL_BODY_LIMIT = 16 * 1024;

const statusInput = z.strictObject({ status: z.enum(['downloaded', 'working', 'done']) });
const id = z.guid().toLowerCase();
const nudgeInput = z.strictObject({ recipientId: id.optional() });
const closeInput = z.strictObject({ recipientIds: z.array(id).min(1).max(50).optional() });

/** A refusal, with `Retry-After` when it is a nudge that came too soon. */
function refusalResponse(error: IssueApiError): Response {
  const response = errorResponse(error);
  const wait = error.details?.retryAfterSeconds;
  if (error.code === 'nudge_too_soon' && typeof wait === 'number') {
    response.headers.set('Retry-After', String(wait));
  }
  return response;
}

const ok = (body: unknown, status: 200 | 201 = 200, replayed?: boolean) =>
  Response.json(body, {
    status,
    headers: replayed ? { ...NO_STORE, 'Idempotent-Replayed': 'true' } : NO_STORE,
  });

/** The parsed body, typed by `schema`; an empty body is `{}`, so a route whose fields are all optional takes none. */
async function readJson<S extends z.ZodType>(
  c: { req: { text(): Promise<string>; raw: Request } },
  schema: S,
): Promise<{ data: z.output<S> } | Response> {
  const text = await c.req.text();
  const wrapped = {
    req: { json: async () => (text.trim() === '' ? {} : JSON.parse(text)) },
  };
  return readBody(wrapped, schema) as Promise<{ data: z.output<S> } | Response>;
}

function pageOptions(c: {
  req: { query(name: string): string | undefined };
}): PageOptions | Response {
  const closed = c.req.query('includeClosed');
  if (closed !== undefined && closed !== 'true' && closed !== 'false') {
    return errorResponse({
      code: 'invalid_input',
      status: 400,
      message: 'includeClosed must be true or false.',
    });
  }
  const limit = c.req.query('limit');
  return {
    includeClosed: closed === 'true',
    ...(c.req.query('cursor') === undefined ? {} : { cursor: c.req.query('cursor') as string }),
    ...(limit === undefined ? {} : { limit: /^\d+$/.test(limit) ? Number(limit) : Number.NaN }),
  };
}

export function createHandoffRoutes(deps: HandoffRouteDeps): Hono {
  const routes = new Hono();
  const limited = createMemberWriteLimit({
    limit: WRITES_PER_MINUTE,
    windowMs: WRITE_WINDOW_MS,
    now: deps.now,
  });
  const large = bodyLimit({ maxSize: SEND_BODY_LIMIT, onError: tooLarge });
  const small = bodyLimit({ maxSize: SMALL_BODY_LIMIT, onError: tooLarge });
  const base = '/w/:workspaceId/handoffs';
  const one = `${base}/:handoffId`;

  routes.post(base, large, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const body = await readJson(c, sendHandoffInput);
    if (body instanceof Response) return body;
    const result = await sendHandoff(deps.orm, actor, body.data, {
      idempotencyKey: c.req.header('idempotency-key'),
      ...(deps.limits ? { limits: deps.limits } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    return result.ok
      ? ok({ handoff: result.value }, 201, result.replayed)
      : refusalResponse(result);
  });

  // The fixed paths come before `/:handoffId`, which would take them for an id.
  for (const [path, list] of [
    ['inbox', listInbox],
    ['sent', listSent],
  ] as const) {
    routes.get(`${base}/${path}`, async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const options = pageOptions(c);
      if (options instanceof Response) return options;
      const result = await list(deps.orm, actor, options);
      return result.ok ? ok(result.value) : refusalResponse(result);
    });
  }

  routes.get(one, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await getHandoff(deps.orm, actor, c.req.param('handoffId'));
    return result.ok ? ok({ handoff: result.value }) : refusalResponse(result);
  });

  routes.get(`${one}/thread`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await getThread(deps.orm, actor, c.req.param('handoffId'));
    return result.ok ? ok(result.value) : refusalResponse(result);
  });

  routes.post(`${one}/take`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const result = await takeHandoff(deps.orm, actor, c.req.param('handoffId'), {
      ...(deps.now ? { now: deps.now } : {}),
    });
    return result.ok ? ok({ handoff: result.value }) : refusalResponse(result);
  });

  routes.post(`${one}/status`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const body = await readJson(c, statusInput);
    if (body instanceof Response) return body;
    const result = await setRecipientStatus(
      deps.orm,
      actor,
      c.req.param('handoffId'),
      body.data.status,
      { ...(deps.now ? { now: deps.now } : {}) },
    );
    return result.ok ? ok({ recipient: result.value }) : refusalResponse(result);
  });

  routes.post(`${one}/nudge`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const body = await readJson(c, nudgeInput);
    if (body instanceof Response) return body;
    const result = await nudgeHandoff(
      deps.orm,
      actor,
      c.req.param('handoffId'),
      body.data.recipientId,
      { ...(deps.now ? { now: deps.now } : {}) },
    );
    return result.ok ? ok(result.value) : refusalResponse(result);
  });

  routes.post(`${one}/cancel`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const result = await cancelHandoff(deps.orm, actor, c.req.param('handoffId'), {
      ...(deps.files ? { storage: deps.files } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    return result.ok ? ok(result.value) : refusalResponse(result);
  });

  routes.post(`${one}/close`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const body = await readJson(c, closeInput);
    if (body instanceof Response) return body;
    const result = await closeFor(
      deps.orm,
      actor,
      c.req.param('handoffId'),
      body.data.recipientIds,
      { ...(deps.now ? { now: deps.now } : {}) },
    );
    return result.ok ? ok(result.value) : refusalResponse(result);
  });

  routes.post(`${one}/undo`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    const result = await undoSend(deps.orm, actor, c.req.param('handoffId'), {
      ...(deps.files ? { storage: deps.files } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    return result.ok ? ok(result.value) : refusalResponse(result);
  });

  return routes;
}
