// Issue search: `GET /w/:workspaceId/search?q=&teamId=&includeArchived=&limit=` -> `{ hits }`. Refusals are `{ error,
// message }`: 400 `invalid_input` for a query string that is not valid (a query of more than 200 characters never
// reaches the database), 401 without a session, 404 for a team the person cannot see (the same answer as for an unknown
// team), 429 `rate_limited` past 120 searches a minute by one member, 503 `search_timeout` for a search the database
// cancelled after two seconds. Every answer is private to the person who asked: `Cache-Control: no-store`.
import { searchParams } from '@torch/shared/search';
import { Hono } from 'hono';
import type { Orm } from '../db.ts';
import { errorResponse } from '../issues/errors.ts';
import { actorOf, createMemberWriteLimit, NO_STORE, WRITE_WINDOW_MS } from '../issues/http.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';
import { searchIssues } from './service.ts';

/** Searches one member may make in a minute. A person typing makes a few a second at most (the palette waits 100 ms). */
export const SEARCHES_PER_MINUTE = 120;

export type SearchRouteDeps = {
  orm: Orm;
  auth: ActorResolver;
  now?: () => Date;
  /** Tests lower it; the default is two seconds. */
  statementTimeoutMs?: number;
};

export function createSearchRoutes(deps: SearchRouteDeps): Hono {
  const routes = new Hono();
  const limited = createMemberWriteLimit({
    limit: SEARCHES_PER_MINUTE,
    windowMs: WRITE_WINDOW_MS,
    now: deps.now,
    message: 'Too many searches in a short time. Try again in a moment.',
  });

  routes.get('/w/:workspaceId/search', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const tooMany = limited(actor);
    if (tooMany) return tooMany;

    const parsed = searchParams.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const where = first?.path.length ? `${first.path.join('.')}: ` : '';
      return errorResponse({
        code: 'invalid_input',
        status: 400,
        message: `${where}${first?.message ?? 'The request is not valid.'}`,
      });
    }
    const result = await searchIssues(deps.orm, actor, parsed.data, {
      ...(deps.statementTimeoutMs === undefined
        ? {}
        : { statementTimeoutMs: deps.statementTimeoutMs }),
    });
    return result.ok ? Response.json(result.value, { headers: NO_STORE }) : errorResponse(result);
  });

  return routes;
}
