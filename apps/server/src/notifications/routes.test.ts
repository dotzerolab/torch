import { notification } from '@torch/shared/db/schema';
import { beforeAll, describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import {
  createRouteProbeApp,
  createWorld,
  ENDPOINTS,
  patternOf,
  type ROLES,
  type World,
} from '../test/endpoints.ts';
import { makeServiceTokenIn } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[notifications/routes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const CASES = ENDPOINTS.filter((c) => c.name.startsWith('notifications: '));
const ORIGIN = 'http://app.example.test';

describe('notification routes in the endpoint table', () => {
  const registered = listRoutes(createRouteProbeApp())
    .map((route) => `${route.method} ${route.path}`)
    .filter((pattern) => pattern.includes('/notification'));

  it('every notification route has a case, and every case is a route', () => {
    const covered = CASES.map(patternOf);
    expect(registered.filter((pattern) => !covered.includes(pattern))).toEqual([]);
    expect(covered.filter((pattern) => !registered.includes(pattern))).toEqual([]);
  });

  it('the app has the six notification routes', () => {
    expect([...new Set(registered)].sort()).toEqual(
      [
        'GET /api/w/:workspaceId/notification-preferences',
        'GET /api/w/:workspaceId/notifications',
        'GET /api/w/:workspaceId/notifications/count',
        'POST /api/w/:workspaceId/notifications/archive',
        'POST /api/w/:workspaceId/notifications/read',
        'PUT /api/w/:workspaceId/notification-preferences',
      ].sort(),
    );
  });
});

describe.skipIf(!databaseUrl)('notification routes over HTTP', () => {
  const getDb = useSharedDatabase();
  let world: World;
  beforeAll(async () => {
    world = await createWorld(getDb());
  });

  const call = async (cookie: string, method: string, path: string, body?: unknown) => {
    const res = await world.app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          origin: ORIGIN,
          cookie,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body:
          body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: a test reads fields of answers whose shape each test asserts
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, headers: res.headers, text, json };
  };
  const base = () => `/api/w/${world.a.workspaceId}/notifications`;
  const prefs = () => `/api/w/${world.a.workspaceId}/notification-preferences`;
  const someone = async (role: (typeof ROLES)[number] = 'member') => {
    const attempt = await world.attempt(world.a, role, CASES[0]);
    return { cookie: attempt.cookie, memberId: attempt.ids.selfId };
  };
  const give = async (memberId: string, count = 1) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const [row] = await getDb()
        .orm.insert(notification)
        .values({
          workspaceId: world.a.workspaceId,
          recipientId: memberId,
          kind: 'mention',
          issueId: world.a.issues.eng,
          dedupeKey: crypto.randomUUID(),
        })
        .returning({ id: notification.id });
      ids.push(row?.id ?? '');
    }
    return ids;
  };

  it('a valid service token on every notification route is 401', async () => {
    const { secret } = await makeServiceTokenIn(getDb(), world.a.workspaceId, world.a.ownerId, [
      world.a.teams.eng,
      world.a.teams.ops,
      world.a.teams.pub,
    ]);
    for (const c of CASES) {
      const own = await world.attempt(world.a, 'owner', c);
      const res = await world.send(c, own.ids, undefined, { authorization: `Bearer ${secret}` });
      expect(res, c.name).toEqual({ status: 401, error: 'unauthenticated' });
    }
  });

  it('no cookie is 401 and a cookie of another workspace is refused', async () => {
    const own = await someone();
    const other = await world.attempt(world.b, 'owner');
    expect((await call('', 'GET', base())).status).toBe(401);
    expect((await call(other.cookie, 'GET', base())).status).toBe(401);
    expect((await call(own.cookie, 'GET', `/api/w/not-a-uuid/notifications`)).status).toBe(404);
  });

  it("lists, counts, marks read and archives the caller's own rows, with no caching", async () => {
    const me = await someone();
    const [first, second, third] = await give(me.memberId, 3);
    const listed = await call(me.cookie, 'GET', base());
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(listed.json.notifications.map((n: { id: string }) => n.id)).toEqual([
      third,
      second,
      first,
    ]);
    expect(listed.json.nextCursor).toBeNull();
    expect((await call(me.cookie, 'GET', `${base()}/count`)).json).toEqual({ count: 3 });

    const read = await call(me.cookie, 'POST', `${base()}/read`, { ids: [first] });
    expect([read.status, read.json]).toEqual([200, { updated: 1 }]);
    expect(
      (await call(me.cookie, 'GET', `${base()}?unreadOnly=true`)).json.notifications,
    ).toHaveLength(2);
    const archived = await call(me.cookie, 'POST', `${base()}/archive`, { ids: [second] });
    expect(archived.json).toEqual({ updated: 1 });
    expect((await call(me.cookie, 'GET', `${base()}/count`)).json).toEqual({ count: 1 });
    expect((await call(me.cookie, 'POST', `${base()}/read`, { all: true })).json).toEqual({
      updated: 1,
    });
    expect((await call(me.cookie, 'GET', `${base()}/count`)).json).toEqual({ count: 0 });
  });

  it("an owner and an admin read none of a member's rows, and cannot mark or archive them", async () => {
    const me = await someone('member');
    const [row] = await give(me.memberId);
    for (const role of ['owner', 'admin'] as const) {
      const other = await someone(role);
      expect((await call(other.cookie, 'GET', base())).json.notifications).toEqual([]);
      expect((await call(other.cookie, 'POST', `${base()}/read`, { ids: [row] })).json).toEqual({
        updated: 0,
      });
      expect((await call(other.cookie, 'POST', `${base()}/archive`, { ids: [row] })).json).toEqual({
        updated: 0,
      });
    }
    expect((await call(me.cookie, 'GET', `${base()}/count`)).json.count).toBeGreaterThanOrEqual(1);
  });

  it('pages with limit and cursor', async () => {
    const me = await someone('guest');
    await give(me.memberId, 5);
    const first = await call(me.cookie, 'GET', `${base()}?limit=2`);
    expect(first.json.notifications).toHaveLength(2);
    const next = await call(me.cookie, 'GET', `${base()}?limit=2&cursor=${first.json.nextCursor}`);
    expect(next.json.notifications).toHaveLength(2);
    const ids = [...first.json.notifications, ...next.json.notifications].map(
      (n: { id: string }) => n.id,
    );
    expect(new Set(ids).size).toBe(4);
  });

  it('list parameters are checked: a bad limit, cursor or flag is 400', async () => {
    const me = await someone();
    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'cursor=!!', 'unreadOnly=maybe']) {
      expect((await call(me.cookie, 'GET', `${base()}?${query}`)).status, query).toBe(400);
    }
  });

  it('bodies are checked: no ids, a bad id, an unknown field, a mix and a huge body are refused', async () => {
    const me = await someone();
    const bad: [string, unknown][] = [
      ['read', {}],
      ['read', { ids: [] }],
      ['read', { ids: ['nope'] }],
      ['read', { all: false }],
      ['read', { all: true, ids: [crypto.randomUUID()] }],
      ['read', { ids: [crypto.randomUUID()], extra: 1 }],
      ['archive', { all: true }],
      ['archive', { ids: Array.from({ length: 201 }, () => crypto.randomUUID()) }],
    ];
    for (const [route, body] of bad) {
      expect(
        (await call(me.cookie, 'POST', `${base()}/${route}`, body)).status,
        JSON.stringify(body),
      ).toBe(400);
    }
    expect((await call(me.cookie, 'POST', `${base()}/read`, 'not json')).status).toBe(400);
    expect((await call(me.cookie, 'POST', `${base()}/read`, 'x'.repeat(20 * 1024))).status).toBe(
      413,
    );
  });

  it('preferences: defaults, save, and a refusal for an unknown kind', async () => {
    const me = await someone('admin');
    const defaults = await call(me.cookie, 'GET', prefs());
    expect(defaults.status).toBe(200);
    expect(defaults.json.preferences).toHaveLength(7);
    expect(
      defaults.json.preferences.find((p: { kind: string }) => p.kind === 'subscribed_state'),
    ).toEqual({
      kind: 'subscribed_state',
      inApp: true,
      email: false,
    });
    const saved = await call(me.cookie, 'PUT', prefs(), {
      preferences: [{ kind: 'subscribed_state', inApp: false, email: false }],
    });
    expect(
      saved.json.preferences.find((p: { kind: string }) => p.kind === 'subscribed_state').inApp,
    ).toBe(false);
    expect(
      (await call(me.cookie, 'GET', prefs())).json.preferences.find(
        (p: { kind: string }) => p.kind === 'subscribed_state',
      ).inApp,
    ).toBe(false);
    for (const body of [
      { preferences: [{ kind: 'nonsense', inApp: true, email: true }] },
      { preferences: [{ kind: 'mention', inApp: 'yes', email: true }] },
      { preferences: [{ kind: 'mention', inApp: true }] },
      { preferences: [{ kind: 'mention', inApp: true, email: true, extra: 1 }] },
      { other: [] },
    ]) {
      expect((await call(me.cookie, 'PUT', prefs(), body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});
