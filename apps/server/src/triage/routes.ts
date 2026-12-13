// The triage queue, mounted by `planning/routes.ts` under `/api`. Every route is `/w/:workspaceId/...` and answers for the
// actor of that workspace; refusals are `{ error, message, details? }` (see issues/errors.ts, documented in docs/api/triage.md).
//   POST /w/:ws/issues/:issueId/triage  { action: 'accept' | 'decline' | 'duplicate', ... }  -> { txid }
//   GET  /w/:ws/triage/counts                                                                -> { counts: [{ teamId, count }] }
// The POST takes the optional header `Idempotency-Key`; a replay answers the stored answer with `Idempotent-Replayed: true`.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { errorResponse } from '../issues/errors.ts';
import {
  actorOf,
  answerHeaders,
  idempotencyKeyOf,
  NO_STORE,
  readBody,
  tooLarge,
} from '../issues/http.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import type { PlanningRouteDeps } from '../planning/deps.ts';
import { triageCounts } from './counts.ts';
import { type TriageActionInput, triageActionInput } from './inputs.ts';
import { acceptIssue, declineIssue, markDuplicate, type TriageResult } from './service.ts';

/** The largest body a triage action takes: a comment of 20000 characters, with room for the rest. */
const TRIAGE_BODY_LIMIT = 128 * 1024;

/** The service of the action in the body, called with the fields of that action only. */
function act(
  deps: PlanningRouteDeps,
  actor: ClientActor,
  issueId: string,
  input: TriageActionInput,
  opts: { idempotencyKey: string | undefined },
): Promise<TriageResult> {
  switch (input.action) {
    case 'accept': {
      const { action: _action, ...fields } = input;
      return acceptIssue(deps.orm, actor, issueId, fields, opts);
    }
    case 'decline': {
      const { action: _action, ...fields } = input;
      return declineIssue(deps.orm, actor, issueId, fields, opts);
    }
    case 'duplicate': {
      const { action: _action, ...fields } = input;
      return markDuplicate(deps.orm, actor, issueId, fields, opts);
    }
  }
}

export function createTriageRoutes(deps: PlanningRouteDeps): Hono {
  const routes = new Hono();

  routes.post(
    '/w/:workspaceId/issues/:issueId/triage',
    bodyLimit({ maxSize: TRIAGE_BODY_LIMIT, onError: tooLarge }),
    async (c) => {
      const actor = await actorOf(c, deps.auth);
      if (actor instanceof Response) return actor;
      const key = idempotencyKeyOf(c);
      if (key instanceof Response) return key;
      const body = await readBody(c, triageActionInput);
      if (body instanceof Response) return body;

      const issueId = c.req.param('issueId');
      const opts = { idempotencyKey: key };
      const input = body.data as TriageActionInput;
      const result = await act(deps, actor, issueId, input, opts);
      return result.ok
        ? Response.json({ txid: result.txid }, { headers: answerHeaders(result.replayed) })
        : errorResponse(result);
    },
  );

  routes.get('/w/:workspaceId/triage/counts', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    return Response.json(await triageCounts(deps.orm, actor), { headers: NO_STORE });
  });

  return routes;
}
