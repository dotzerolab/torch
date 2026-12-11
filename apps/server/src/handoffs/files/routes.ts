// HTTP wrapper around the handoff file functions, mounted under `/api`. Session only (a service token is no session:
// 401). Refusals are `{ error, message, details? }`, no answer is cached, and a file of a handoff the caller is not a
// party to is 404 for every role. Without storage (no S3_ENDPOINT) every call that needs it answers 503
// `storage_unavailable` after the session check; the list needs only the database.
//
//   POST   /w/:ws/handoff-files                     { path, size, contentTypeHint? } -> 201 { file, upload }
//   POST   /w/:ws/handoff-files/:id/complete        -> { file }
//   DELETE /w/:ws/handoff-files/:id                 -> { id } (a staged file only)
//   GET    /w/:ws/handoffs/:id/files                -> { files }
//   GET    /w/:ws/handoff-files/:id/url             -> { url, expiresAt } (10 minutes, a download)
//   GET    /w/:ws/handoff-files/:id/text            -> { text, truncated } (up to 200 KB, UTF-8 text only)
//   GET    /w/:ws/handoffs/:id/manifest             -> { files: [{ id, path, size, url }], totalBytes } (marks a take)
//
// A signed URL is minted per request after the permission check, never stored and never logged. Nothing here is served
// as a page: every answer is JSON, and the file bytes only ever travel from the storage to the browser.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Orm } from '../../db.ts';
import type { FileStorage } from '../../files/storage.ts';
import { errorResponse } from '../../issues/errors.ts';
import { actorOf, createMemberWriteLimit, NO_STORE, tooLarge } from '../../issues/http.ts';
import type { ActorResolver } from '../../permissions/load-actor.ts';
import type { HandoffResult } from '../errors.ts';
import type { HandoffLimits } from './limits.ts';
import { getDownloadManifest, getHandoffFileUrl, listHandoffFiles } from './read.ts';
import { completeHandoffFile, initHandoffFile, removeStagedFile } from './service.ts';
import { readHandoffText } from './text.ts';

export type HandoffFileRouteDeps = {
  orm: Orm;
  auth: ActorResolver;
  files?: FileStorage;
  limits: HandoffLimits;
  now?: () => Date;
};

const BODY_LIMIT = 16 * 1024;
/** A folder of 1000 files is 2000 calls: a budget of its own, far above the one of ordinary writes. */
export const UPLOAD_CALLS_PER_MINUTE = 1200;
const WINDOW_MS = 60_000;

// A file read can carry text the sender chose: never let a browser guess another type for an answer.
const NOSNIFF = { 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown, status: 200 | 201 = 200) =>
  Response.json(body, { status, headers: { ...NO_STORE, ...NOSNIFF } });
const refused = (error: Parameters<typeof errorResponse>[0]) => {
  const response = errorResponse(error);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return response;
};
const answer = <T>(
  result: HandoffResult<T>,
  wrap: (value: T) => unknown,
  status: 200 | 201 = 200,
) => (result.ok ? json(wrap(result.value), status) : refused(result));

export function createHandoffFileRoutes(deps: HandoffFileRouteDeps): Hono {
  const routes = new Hono();
  const small = bodyLimit({ maxSize: BODY_LIMIT, onError: tooLarge });
  const limited = createMemberWriteLimit({
    limit: UPLOAD_CALLS_PER_MINUTE,
    windowMs: WINDOW_MS,
    now: deps.now,
    message: 'Too many uploads in a short time. Try again in a moment.',
  });
  const unavailable = () => refused({ code: 'storage_unavailable', status: 503 });
  const clock = deps.now ? { now: deps.now } : {};
  const fileBase = '/w/:workspaceId/handoff-files';
  const file = `${fileBase}/:fileId`;
  const handoff = '/w/:workspaceId/handoffs/:handoffId';

  routes.post(fileBase, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.files) return unavailable();
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return refused({ code: 'invalid_input', status: 400 });
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return refused({ code: 'invalid_input', status: 400 });
    }
    return answer(
      await initHandoffFile(deps.orm, deps.files, actor, body, deps.limits, clock),
      (value) => value,
      201,
    );
  });

  routes.post(`${file}/complete`, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.files) return unavailable();
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    return answer(
      await completeHandoffFile(deps.orm, deps.files, actor, c.req.param('fileId'), clock),
      (value) => ({ file: value }),
    );
  });

  routes.delete(file, small, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.files) return unavailable();
    const slowDown = limited(actor);
    if (slowDown) return slowDown;
    return answer(
      await removeStagedFile(deps.orm, deps.files, actor, c.req.param('fileId'), clock),
      () => ({ id: c.req.param('fileId') }),
    );
  });

  routes.get(`${handoff}/files`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    return answer(await listHandoffFiles(deps.orm, actor, c.req.param('handoffId')), (value) => ({
      files: value,
    }));
  });

  routes.get(`${file}/url`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.files) return unavailable();
    return answer(
      await getHandoffFileUrl(deps.orm, deps.files, actor, c.req.param('fileId'), clock),
      (value) => value,
    );
  });

  routes.get(`${file}/text`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.files) return unavailable();
    return answer(
      await readHandoffText(deps.orm, deps.files, actor, c.req.param('fileId')),
      (value) => value,
    );
  });

  routes.get(`${handoff}/manifest`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.files) return unavailable();
    return answer(
      await getDownloadManifest(deps.orm, deps.files, actor, c.req.param('handoffId'), clock),
      (value) => value,
    );
  });

  return routes;
}
