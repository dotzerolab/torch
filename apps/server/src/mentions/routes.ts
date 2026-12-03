// People who can be mentioned: `GET /w/:workspaceId/teams/:teamId/mention-candidates` -> `{ members }`, each an id, a name
// and a handle. Refusals are `{ error, message }`: 401 without a session, 404 for a team the person cannot see (the same
// answer as for an unknown team or one of another workspace), 429 `rate_limited` past 120 reads a minute by one member.
// Every answer is private to the person who asked: `Cache-Control: no-store`.
import { Hono } from 'hono';
import type { Orm } from '../db.ts';
import { errorResponse } from '../issues/errors.ts';
import { actorOf, createMemberWriteLimit, NO_STORE, WRITE_WINDOW_MS } from '../issues/http.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';
import { listMentionCandidates } from './service.ts';

/** Reads one member may make in a minute: the editor asks once per team on first use and again on focus. */
export const MENTION_READS_PER_MINUTE = 120;

export type MentionRouteDeps = { orm: Orm; auth: ActorResolver; now?: () => Date };

export function createMentionRoutes(deps: MentionRouteDeps): Hono {
  const routes = new Hono();
  const limited = createMemberWriteLimit({
    limit: MENTION_READS_PER_MINUTE,
    windowMs: WRITE_WINDOW_MS,
    now: deps.now,
    message: 'Too many requests in a short time. Try again in a moment.',
  });

  routes.get('/w/:workspaceId/teams/:teamId/mention-candidates', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const tooMany = limited(actor);
    if (tooMany) return tooMany;
    const result = await listMentionCandidates(deps.orm, actor, c.req.param('teamId'));
    return result.ok
      ? Response.json({ members: result.value }, { headers: NO_STORE })
      : errorResponse(result);
  });

  return routes;
}
