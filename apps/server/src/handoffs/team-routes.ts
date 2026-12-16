// The read views over people and handoffs, mounted under `/api`: who can receive a handoff, who has what, and the report
// of a period. Session only (a service token is no session: 401); no answer is cached.
//
//   GET /w/:ws/team            -> { people: [{ id, handle, name, activated }] } (a guest gets the people they can see)
//   GET /w/:ws/team-load       -> { people: [{ id, handle, name, open: [...] }] } (403 for a guest)
//   GET /w/:ws/handoff-report  -> { report } (403 for a guest);
//        ?period=last_week (default) | this_week | days&days=1..366, or ?from=YYYY-MM-DD&until=YYYY-MM-DD (until included)
import type { PeriodSpec } from '@torch/shared/handoff-period';
import { Hono } from 'hono';
import type { Orm } from '../db.ts';
import { errorResponse, type IssueApiError } from '../issues/errors.ts';
import { actorOf, NO_STORE } from '../issues/http.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';
import { getReport } from './report.ts';
import { getTeamLoad, listTeamPeople } from './team.ts';

export type PeopleViewDeps = { orm: Orm; auth: ActorResolver; now?: () => Date };

const ok = (body: unknown) => Response.json(body, { status: 200, headers: NO_STORE });

const bad = (message: string): IssueApiError => ({ code: 'invalid_input', status: 400, message });

/** The range the query names, or the 400 to answer. A typo in a parameter is an error, not a silent default. */
function periodOf(query: Record<string, string[]>): PeriodSpec | IssueApiError {
  for (const [key, values] of Object.entries(query)) {
    if (!['period', 'days', 'from', 'until'].includes(key)) return bad(`Unknown parameter ${key}.`);
    if (values.length !== 1) return bad(`${key} is given more than once.`);
  }
  const one = (key: string) => query[key]?.[0];
  const { period, days, from, until } = {
    period: one('period'),
    days: one('days'),
    from: one('from'),
    until: one('until'),
  };
  if (from !== undefined || until !== undefined) {
    if (from === undefined || until === undefined) return bad('from and until go together.');
    if (period !== undefined || days !== undefined)
      return bad('Use a period or from and until, not both.');
    return { from, until };
  }
  if (period === undefined) {
    return days === undefined ? { period: 'last_week' } : bad('days needs period=days.');
  }
  if (period === 'days') {
    if (days === undefined || !/^\d{1,3}$/.test(days))
      return bad('days must be a whole number of 1 to 366.');
    return { period: 'days', days: Number(days) };
  }
  if (period !== 'last_week' && period !== 'this_week')
    return bad('period is last_week, this_week or days.');
  return days === undefined ? { period } : bad('days needs period=days.');
}

export function createPeopleViewRoutes(deps: PeopleViewDeps): Hono {
  const routes = new Hono();
  const base = '/w/:workspaceId';

  // A view takes no query of its own; the report parses its own.
  const noQuery = (c: { req: { queries(): Record<string, string[]> } }) =>
    Object.keys(c.req.queries()).length === 0
      ? null
      : errorResponse(bad('This route takes no query.'));

  routes.get(`${base}/team`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const refused = noQuery(c);
    if (refused) return refused;
    const result = await listTeamPeople(deps.orm, actor);
    return result.ok ? ok(result.value) : errorResponse(result);
  });

  routes.get(`${base}/team-load`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const refused = noQuery(c);
    if (refused) return refused;
    const result = await getTeamLoad(deps.orm, actor);
    return result.ok ? ok(result.value) : errorResponse(result);
  });

  routes.get(`${base}/handoff-report`, async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const spec = periodOf(c.req.queries());
    if ('code' in spec) return errorResponse(spec);
    const result = await getReport(deps.orm, actor, spec, deps.now ? { now: deps.now() } : {});
    return result.ok ? ok({ report: result.value }) : errorResponse(result);
  });

  return routes;
}
