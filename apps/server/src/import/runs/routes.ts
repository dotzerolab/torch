// HTTP wrapper around the import service. Mounted under `/api`; every route is `/w/:workspaceId/import...` and answers for
// the actor of that workspace (the global body limit and CSRF guard sit in front, see app.ts).
//
//   GET    /w/:ws/import                      -> ImportState        (`{ enabled: false }` without SECRETS_KEY)
//   POST   /w/:ws/import/connection           -> ImportConnectAnswer   body { apiKey }       (a recent sign-in; 5 an hour)
//   DELETE /w/:ws/import/connection           -> {}
//   POST   /w/:ws/import/runs                 -> 201 ImportRunAnswer   body { kind, options, dryRunId? }   (an import: a recent sign-in)
//   GET    /w/:ws/import/runs/:id             -> ImportRunDetail
//   GET    /w/:ws/import/runs/:id/notes       -> ImportNotesPage       (?code, ?cursor)
//   POST   /w/:ws/import/runs/:id/cancel      -> ImportRunAnswer
//   POST   /w/:ws/import/finish               -> ImportFinishAnswer    body { teamIds }      (a recent sign-in)
//
// Owners and administrators only, whichever of the session cookie's workspaces: a token of any kind is not a session and
// is 401 here. Every answer is personal and `no-store`. No answer, error or log line holds the key: it is read from the
// body of the one route that takes it, handed to the service, and the refusals of this file never repeat anything the
// caller sent (their message is fixed text).
import {
  IMPORT_ERROR_CODES,
  type ImportErrorCode,
  importConnectInput,
  importFinishInput,
  importNotesQuery,
  importStartInput,
} from '@torch/shared/import-access';
import { canRunImport } from '@torch/shared/permissions';
import { Hono } from 'hono';
import { createRateLimiter } from '../../auth/rate-limit.ts';
import { isRecentSignIn, isSessionResolver } from '../../auth/resolver.ts';
import type { Orm } from '../../db.ts';
import type { ActorResolver } from '../../permissions/load-actor.ts';
import type { SecretsConfig } from '../../secrets/config.ts';
import type { AccessNotifier } from '../../sync/access-bus.ts';
import { actorOfRequest, readJson } from '../../util/admin-http.ts';
import { isUuid } from '../../util/uuid.ts';
import type { ImportHttp } from '../phase.ts';
import type { ImportResult } from './result.ts';
import { createImportService, type ImportService } from './service.ts';

export type ImportRouteDeps = {
  orm: Orm;
  auth: ActorResolver;
  secrets: SecretsConfig;
  http?: ImportHttp;
  accessBus?: AccessNotifier;
  now?: () => Date;
  tlsChecksOff?: () => boolean;
  /** Tests give the service they want to look at; the routes make their own otherwise. */
  service?: ImportService;
};

const MESSAGES: Record<ImportErrorCode, string> = {
  unauthenticated: 'Sign in to continue.',
  forbidden: 'You are not allowed to do this.',
  not_found: 'Not found.',
  invalid_input: 'The request is not valid.',
  rate_limited: 'Too many attempts. Try again later.',
  sign_in_again: 'Sign in again, then repeat this.',
  unauthorized: 'The other tool refused this key.',
  unreachable: 'The other tool did not answer.',
  busy: 'The other tool is busy. Try again in a few minutes.',
  tls_checks_off:
    'This server runs with certificate checks turned off, so the key would go to an unverified host.',
  dry_run_needed: 'An import follows a finished dry run made with the same choices.',
  run_active: 'Another run of this workspace is in progress.',
  wrong_workspace: 'This key opens another organization than the run it would resume.',
  key_needed: 'Type the key again.',
  not_held: 'A team named here is not being moved.',
  key_sees_less: 'This key does not see every team the run was started for.',
  exposure_hidden: 'The report holds an exposure about a team you cannot see.',
};

// Every answer is personal: nothing may be kept by a browser or a proxy.
const NO_STORE = { 'Cache-Control': 'no-store' };

const failure = (code: ImportErrorCode, status: number, headers: Record<string, string> = {}) =>
  Response.json(
    { error: code, message: MESSAGES[code] },
    { status, headers: { ...NO_STORE, ...headers } },
  );

const respond = <T>(result: ImportResult<T>, status: 200 | 201 = 200) =>
  result.ok
    ? Response.json(result.value, { status, headers: NO_STORE })
    : failure(result.code, result.status);

// Compile-time and run-time guard that every code has a message (a new code without one fails here, not in production).
for (const code of IMPORT_ERROR_CODES)
  if (!MESSAGES[code]) throw new Error(`no message for ${code}`);

export function createImportRoutes(deps: ImportRouteDeps): Hono {
  const routes = new Hono();
  const now = deps.now ?? (() => new Date());
  const service =
    deps.service ??
    createImportService({
      orm: deps.orm,
      secrets: deps.secrets,
      http: deps.http,
      accessBus: deps.accessBus,
      now,
      tlsChecksOff: deps.tlsChecksOff,
    });
  // Five attempts an hour per person: a key is a secret of another tool, and this is the one route that tries one.
  const attempts = createRateLimiter({ limit: 5, windowMs: 60 * 60_000 });

  /** Was this person's sign-in within the hour? Only a session has one; anything else is not recent. */
  async function recentSignIn(req: Request, workspaceId: string): Promise<boolean> {
    if (!isSessionResolver(deps.auth)) return false;
    return isRecentSignIn(await deps.auth.signedInAt(req, workspaceId), now());
  }

  routes.get('/w/:workspaceId/import', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return respond(await service.getState(actor));
  });

  routes.post('/w/:workspaceId/import/connection', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.secrets.key) return failure('not_found', 404);
    if (!canRunImport(actor)) return failure('forbidden', 403);
    if (!(await recentSignIn(c.req.raw, actor.workspaceId))) return failure('sign_in_again', 403);
    const read = await readJson(c);
    const parsed = read ? importConnectInput.safeParse(read.body) : null;
    if (!parsed?.success) return failure('invalid_input', 400);
    const hit = attempts.hit(actor.memberId);
    if (!hit.allowed)
      return failure('rate_limited', 429, { 'Retry-After': String(hit.retryAfterSeconds) });
    return respond(await service.connect(actor, parsed.data));
  });

  routes.delete('/w/:workspaceId/import/connection', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return respond(await service.disconnect(actor));
  });

  routes.post('/w/:workspaceId/import/runs', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.secrets.key) return failure('not_found', 404);
    if (!canRunImport(actor)) return failure('forbidden', 403);
    const read = await readJson(c);
    const parsed = read ? importStartInput.safeParse(read.body) : null;
    if (!parsed?.success) return failure('invalid_input', 400);
    // A dry run changes nothing; an import moves a whole workspace.
    if (parsed.data.kind === 'import' && !(await recentSignIn(c.req.raw, actor.workspaceId)))
      return failure('sign_in_again', 403);
    return respond(await service.startRun(actor, parsed.data), 201);
  });

  routes.get('/w/:workspaceId/import/runs/:runId', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const runId = c.req.param('runId');
    if (!isUuid(runId)) return failure('not_found', 404);
    return respond(await service.getRun(actor, runId));
  });

  routes.get('/w/:workspaceId/import/runs/:runId/notes', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const runId = c.req.param('runId');
    if (!isUuid(runId)) return failure('not_found', 404);
    const parsed = importNotesQuery.safeParse(c.req.query());
    if (!parsed.success) return failure('invalid_input', 400);
    return respond(await service.listNotes(actor, runId, parsed.data));
  });

  routes.post('/w/:workspaceId/import/runs/:runId/cancel', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const runId = c.req.param('runId');
    if (!isUuid(runId)) return failure('not_found', 404);
    return respond(await service.cancelRun(actor, runId));
  });

  routes.post('/w/:workspaceId/import/finish', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    if (!deps.secrets.key) return failure('not_found', 404);
    if (!canRunImport(actor)) return failure('forbidden', 403);
    const read = await readJson(c);
    const parsed = read ? importFinishInput.safeParse(read.body) : null;
    if (!parsed?.success) return failure('invalid_input', 400);
    if (!(await recentSignIn(c.req.raw, actor.workspaceId))) return failure('sign_in_again', 403);
    return respond(await service.finishMove(actor, parsed.data));
  });

  return routes;
}
