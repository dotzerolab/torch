// The cycle routes, mounted under `/api` by `planning/routes.ts`; every path is `/w/:workspaceId/...`.
//   GET   /w/:ws/teams/:teamId/cycles[?state=active|upcoming|completed] -> { cycles }
//   GET   /w/:ws/cycles/:cycleId                                        -> { cycle, stats }
//   PATCH /w/:ws/cycles/:cycleId        { name }                        -> { txid }
//   POST  /w/:ws/cycles/:cycleId/complete   (Idempotency-Key accepted)  -> { txid }
// Refusals are `{ error, message }`: 400 bad body, 401, 403 (a guest renaming or completing), 404 (a team the actor cannot
// see answers like a missing cycle), 409 `cycle_not_active`, 422 `idempotency_key_reused`. Documented in docs/api/cycles.md.
import { Hono } from 'hono';
import { z } from 'zod';
import type { PlanningRouteDeps } from '../planning/deps.ts';
import { actorOfRequest, readJson } from '../util/admin-http.ts';
import {
  type CycleFailure,
  type CycleResult,
  completeCycle,
  getCycle,
  isCycleState,
  listCycles,
  renameCycle,
} from './service.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

const MESSAGES: Record<CycleFailure['code'], string> = {
  unauthenticated: 'Sign in to continue.',
  forbidden: 'You are not allowed to do this.',
  not_found: 'Not found.',
  invalid_input: 'The request is not valid.',
  cycle_not_active: 'This cycle is not running.',
  team_moving:
    'This team is still being moved. Its cycles stay as they are until the move is finished.',
  idempotency_key_reused: 'This Idempotency-Key was used for another request.',
};

const failure = (code: CycleFailure['code'], status: CycleFailure['status'], message?: string) =>
  Response.json({ error: code, message: message ?? MESSAGES[code] }, { status, headers: NO_STORE });

const answer = <T>(result: CycleResult<T>, body: (value: T) => unknown): Response =>
  result.ok
    ? Response.json(body(result.value), {
        headers: result.replayed ? { ...NO_STORE, 'Idempotent-Replayed': 'true' } : NO_STORE,
      })
    : failure(result.code, result.status);

const renameInput = z.strictObject({ name: z.string().trim().min(1).max(80) });

export function createCycleRoutes(deps: PlanningRouteDeps): Hono {
  const routes = new Hono();
  const now = () => deps.now?.() ?? new Date();

  routes.get('/w/:workspaceId/teams/:teamId/cycles', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const state = c.req.query('state');
    if (state !== undefined && !isCycleState(state)) return failure('invalid_input', 400);
    return answer(await listCycles(deps.orm, actor, c.req.param('teamId'), state), (cycles) => ({
      cycles,
    }));
  });

  routes.get('/w/:workspaceId/cycles/:cycleId', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    return answer(
      await getCycle(deps.orm, actor, c.req.param('cycleId'), { now: now() }),
      (value) => value,
    );
  });

  routes.patch('/w/:workspaceId/cycles/:cycleId', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const json = await readJson(c);
    if (!json) return failure('invalid_input', 400);
    const input = renameInput.safeParse(json.body);
    if (!input.success) return failure('invalid_input', 400, input.error.issues[0]?.message);
    return answer(await renameCycle(deps.orm, actor, c.req.param('cycleId'), input.data), (v) => v);
  });

  routes.post('/w/:workspaceId/cycles/:cycleId/complete', async (c) => {
    const actor = await actorOfRequest(c, deps.auth);
    if (actor instanceof Response) return actor;
    const key = c.req.header('idempotency-key');
    if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) {
      return failure('invalid_input', 400, 'Idempotency-Key must be 1 to 128 visible characters.');
    }
    return answer(
      await completeCycle(deps.orm, actor, c.req.param('cycleId'), {
        now: now(),
        idempotencyKey: key,
      }),
      (v) => v,
    );
  });

  return routes;
}
