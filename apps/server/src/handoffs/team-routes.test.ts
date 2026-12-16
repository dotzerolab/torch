import { beforeAll, describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import {
  createRouteProbeApp,
  createWorld,
  ENDPOINTS,
  type EndpointCase,
  patternOf,
  type ROLES,
  type World,
} from '../test/endpoints.ts';
import { makeServiceTokenIn } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/team-routes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const VIEW_CASES = ENDPOINTS.filter((c) => c.name.startsWith('handoff views: '));
const ORIGIN = 'http://app.example.test';

describe('the people views in the endpoint table', () => {
  const registered = listRoutes(createRouteProbeApp())
    .map((route) => `${route.method} ${route.path}`)
    .filter((pattern) => /\/(team|team-load|handoff-report)$/.test(pattern));

  it('the app has the three routes, each with a case', () => {
    expect([...new Set(registered)].sort()).toEqual(
      [
        'GET /api/w/:workspaceId/handoff-report',
        'GET /api/w/:workspaceId/team',
        'GET /api/w/:workspaceId/team-load',
      ].sort(),
    );
    expect(VIEW_CASES.map(patternOf).sort()).toEqual([...new Set(registered)].sort());
  });
});

describe.skipIf(!databaseUrl)('the people views over HTTP', () => {
  const getDb = useSharedDatabase();
  let world: World;
  beforeAll(async () => {
    world = await createWorld(getDb());
  });

  const byName = (name: string): EndpointCase => {
    const found = ENDPOINTS.find((c) => c.name === name);
    if (!found) throw new Error(`no case ${name}`);
    return found;
  };
  const get = async (name: string, role: (typeof ROLES)[number], query = '') => {
    const c = byName(name);
    const attempt = await world.attempt(world.a, role, c);
    const res = await world.app.fetch(
      new Request(`${ORIGIN}${c.path(attempt.ids)}${query}`, {
        headers: { origin: ORIGIN, cookie: attempt.cookie },
      }),
    );
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: a test reads fields of answers whose shape each test asserts
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, json, text };
  };

  it('a guest gets 403 on load and report and 200 on the team list', async () => {
    expect((await get('handoff views: team load', 'guest')).status).toBe(403);
    expect((await get('handoff views: report', 'guest')).status).toBe(403);
    const team = await get('handoff views: team list', 'guest');
    expect(team.status).toBe(200);
    expect(Array.isArray(team.json.people)).toBe(true);
  });

  it('every other role gets the three answers, never cached', async () => {
    for (const role of ['member', 'admin', 'owner'] as const) {
      const team = await get('handoff views: team list', role);
      const load = await get('handoff views: team load', role);
      const report = await get('handoff views: report', role);
      expect([team.status, load.status, report.status], role).toEqual([200, 200, 200]);
      for (const res of [team, load, report])
        expect(res.headers.get('cache-control')).toBe('no-store');
      expect(team.json.people.length).toBeGreaterThan(0);
      expect(load.json.people.length).toBeGreaterThan(0);
      expect(report.json.report.totals).toBeDefined();
    }
  });

  it('the report defaults to last week and takes this week, N days and from/until', async () => {
    const name = 'handoff views: report';
    const week = (await get(name, 'member')).json.report.period;
    const msWeek = (period: { from: string; until: string }) =>
      new Date(period.until).getTime() - new Date(period.from).getTime();
    expect(msWeek(week)).toBeGreaterThanOrEqual(167 * 3_600_000);
    expect(msWeek(week)).toBeLessThanOrEqual(169 * 3_600_000);
    expect((await get(name, 'member', '?period=last_week')).json.report.period).toEqual(week);
    const thisWeek = (await get(name, 'member', '?period=this_week')).json.report.period;
    expect(thisWeek.from).toBe(week.until);
    const days = (await get(name, 'member', '?period=days&days=7')).json.report.period;
    expect(new Date(days.until).getTime() - new Date(days.from).getTime()).toBeGreaterThan(
      6 * 86_400_000,
    );
    const range = (await get(name, 'member', '?from=2026-03-01&until=2026-03-31')).json.report;
    expect(range.period.from.startsWith('2026-')).toBe(true);
  });

  it('a query that makes no sense is 400 invalid_input', async () => {
    const name = 'handoff views: report';
    for (const query of [
      '?period=yesterday',
      '?period=days',
      '?period=days&days=0',
      '?period=days&days=abc',
      '?period=days&days=367',
      '?from=2026-03-01',
      '?until=2026-03-01',
      '?from=2026-03-31&until=2026-03-01',
      '?period=last_week&from=2026-03-01&until=2026-03-31',
      '?period=this_week&days=3',
      '?nope=1',
      '?period=last_week&period=this_week',
    ]) {
      const res = await get(name, 'member', query);
      expect(res.status, query).toBe(400);
      expect(res.json.error, query).toBe('invalid_input');
    }
  });

  it('the team list and the team load take no query', async () => {
    for (const name of ['handoff views: team list', 'handoff views: team load']) {
      expect((await get(name, 'member', '?nope=1')).status, name).toBe(400);
    }
  });

  it('a valid service token on each route is 401', async () => {
    const { secret } = await makeServiceTokenIn(getDb(), world.a.workspaceId, world.a.ownerId, [
      world.a.teams.eng,
      world.a.teams.ops,
      world.a.teams.pub,
    ]);
    for (const c of VIEW_CASES) {
      const own = await world.attempt(world.a, 'owner', c);
      const res = await world.send(c, own.ids, undefined, { authorization: `Bearer ${secret}` });
      expect(res, c.name).toEqual({ status: 401, error: 'unauthenticated' });
    }
  });

  it('a session of workspace B on workspace A is refused', async () => {
    const c = byName('handoff views: team load');
    const theirs = await world.attempt(world.b, 'owner');
    const mine = await world.attempt(world.a, 'owner', c);
    expect((await world.sendRaw(c, mine.ids, theirs.cookie)).status).toBe(401);
  });
});
