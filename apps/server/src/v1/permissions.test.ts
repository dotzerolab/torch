// The auth exit gate for service tokens. A token is a credential for /api/v1 and for nothing else: the cookie API
// ignores `Authorization`, and /api/v1 ignores cookies. This file holds the fence between the two; the rest of the
// permission tests for service accounts is added beside it.
import { beforeAll, describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import { createRouteProbeApp, createWorld, ENDPOINTS, type World } from '../test/endpoints.ts';
import { makeServiceTokenIn } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[v1/permissions.test] SKIPPED the service token permission tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe('the bearer fence is structural', () => {
  it('no /api/v1 route path contains "handoff" (P2 puts its session-only routes in ENDPOINTS, where the loop below fences them)', () => {
    const v1 = listRoutes(createRouteProbeApp()).filter((route) =>
      route.path.startsWith('/api/v1'),
    );

    expect(v1.length).toBeGreaterThan(0);
    for (const route of v1) expect(route.path.toLowerCase(), route.path).not.toContain('handoff');
  });
});

describe.skipIf(!databaseUrl)('a service token is not a session', () => {
  const getDb = useSharedDatabase();
  let world: World;
  let secret: string;
  beforeAll(async () => {
    const db = getDb();
    world = await createWorld(db);
    const { a } = world;
    // The account lists every team of the workspace and is made by its owner: the most a token can ever be.
    ({ secret } = await makeServiceTokenIn(db, a.workspaceId, a.ownerId, [
      a.teams.eng,
      a.teams.ops,
      a.teams.pub,
    ]));
  });

  for (const c of ENDPOINTS) {
    it(`a valid token on ${c.name}: 401 unauthenticated`, async () => {
      const own = await world.attempt(world.a, 'owner', c);

      // The ids are the token's own workspace's: the refusal is not a mismatch, the credential is simply not one.
      const res = await world.send(c, own.ids, undefined, { authorization: `Bearer ${secret}` });

      expect(res).toEqual({ status: 401, error: 'unauthenticated' });
    });
  }

  it('a token next to a valid session changes nothing: the cookie decides, as the person', async () => {
    const c = ENDPOINTS.find((e) => e.name === 'members: list');
    if (!c) throw new Error('no members: list case');
    const owner = await world.attempt(world.a, 'owner', c);
    const guest = await world.attempt(world.a, 'guest', c);

    const asOwner = await world.send(c, owner.ids, owner.cookie, {
      authorization: `Bearer ${secret}`,
    });
    const asGuest = await world.send(c, guest.ids, guest.cookie, {
      authorization: `Bearer ${secret}`,
    });

    // The guest is refused although the header holds a token of an account that is also a guest of every team.
    expect(asOwner.status).toBe(200);
    expect(asGuest.status).toBe(403);
  });
});
