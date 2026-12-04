import { savedView } from '@torch/shared/db/schema';
import {
  DEFAULT_DISPLAY,
  MAX_VIEWS_PER_MEMBER_PER_TEAM,
  type SavedViewDto,
} from '@torch/shared/views';
import { describe, expect, it } from 'vitest';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture, withTempDatabase } from '../test/fixtures.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[views/routes.test] SKIPPED the saved view route tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

type Db = Parameters<Parameters<typeof withTempDatabase>[0]>[0];

describe.skipIf(!databaseUrl)('saved view routes', () => {
  async function setup(db: Db) {
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db);
    const cookieOf = async (who: keyof typeof f.members) =>
      (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
    const member = await cookieOf('member');
    const base = `/api/w/${f.workspaceId}/views`;
    const body = (over: Record<string, unknown> = {}) => ({
      name: 'Urgent mine',
      teamId: f.teams.eng.id,
      filters: { priority: [1] },
      display: DEFAULT_DISPLAY,
      shared: false,
      ...over,
    });
    return { f, t, cookieOf, member, base, body };
  }

  it('POST creates a view: 201 with the view, never cached', async () => {
    await withTempDatabase(async (db) => {
      const { f, t, member, base, body } = await setup(db);

      const res = await t.post(base, body(), { cookie: member });

      expect(res.status).toBe(201);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const json = (await res.json()) as { view: SavedViewDto };
      expect(json.view).toMatchObject({
        name: 'Urgent mine',
        teamId: f.teams.eng.id,
        ownerId: f.members.member.id,
        shared: false,
      });
    });
  });

  it('POST past the limit is 409 view_limit with a readable message, and a person of another team still creates', async () => {
    await withTempDatabase(async (db) => {
      const { f, t, member, base, body, cookieOf } = await setup(db);
      await db.orm.insert(savedView).values(
        Array.from({ length: MAX_VIEWS_PER_MEMBER_PER_TEAM }, (_, index) => ({
          workspaceId: f.workspaceId,
          teamId: f.teams.eng.id,
          ownerId: f.members.member.id,
          name: `Filled ${index}`,
          filters: {},
          display: DEFAULT_DISPLAY,
          shared: false,
        })),
      );

      const refused = await t.post(base, body(), { cookie: member });

      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: 'view_limit',
        message: expect.stringContaining('100 views'),
      });
      const other = await t.post(base, body(), { cookie: await cookieOf('admin') });
      expect(other.status).toBe(201);
    });
  });

  it('GET lists the views of a team, with the owner first', async () => {
    await withTempDatabase(async (db) => {
      const { f, t, member, base, body, cookieOf } = await setup(db);
      await t.post(base, body({ name: 'Mine' }), { cookie: member });
      await t.post(base, body({ name: 'Shared by the owner', shared: true }), {
        cookie: await cookieOf('owner'),
      });

      const res = await t.get(`${base}?teamId=${f.teams.eng.id}`, { cookie: member });

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const json = (await res.json()) as { views: SavedViewDto[] };
      expect(json.views.map((view) => view.name)).toEqual(['Mine', 'Shared by the owner']);
    });
  });

  it('GET of a team the person cannot see is 404; without a session it is 401', async () => {
    await withTempDatabase(async (db) => {
      const { f, t, base, cookieOf } = await setup(db);

      const hidden = await t.get(`${base}?teamId=${f.teams.ops.id}`, {
        cookie: await cookieOf('guest'),
      });
      const anonymous = await t.get(base);

      expect(hidden.status).toBe(404);
      expect(((await hidden.json()) as { error: string }).error).toBe('not_found');
      expect(anonymous.status).toBe(401);
    });
  });

  it('PATCH changes a view; an unknown filter key is 400', async () => {
    await withTempDatabase(async (db) => {
      const { t, member, base, body } = await setup(db);
      const created = (await (await t.post(base, body(), { cookie: member })).json()) as {
        view: SavedViewDto;
      };

      const ok = await t.request(
        'PATCH',
        `${base}/${created.view.id}`,
        { name: 'Renamed' },
        { cookie: member },
      );
      const bad = await t.request(
        'PATCH',
        `${base}/${created.view.id}`,
        { filters: { colour: 'red' } },
        { cookie: member },
      );

      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { view: SavedViewDto }).view.name).toBe('Renamed');
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe('invalid_input');
    });
  });

  it('the same body that is refused for a guest (shared) is a 403 with the `forbidden` code', async () => {
    await withTempDatabase(async (db) => {
      const { t, base, body, cookieOf } = await setup(db);

      const res = await t.post(base, body({ shared: true }), { cookie: await cookieOf('guest') });

      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('forbidden');
    });
  });

  it('DELETE removes a view; a second DELETE is 404', async () => {
    await withTempDatabase(async (db) => {
      const { t, member, base, body } = await setup(db);
      const created = (await (await t.post(base, body(), { cookie: member })).json()) as {
        view: SavedViewDto;
      };

      const first = await t.request('DELETE', `${base}/${created.view.id}`, undefined, {
        cookie: member,
      });
      const second = await t.request('DELETE', `${base}/${created.view.id}`, undefined, {
        cookie: member,
      });

      expect(first.status).toBe(200);
      expect(((await first.json()) as { id: string }).id).toBe(created.view.id);
      expect(second.status).toBe(404);
    });
  });

  it('a body over 16 KiB is 413, a body that is not JSON is 400', async () => {
    await withTempDatabase(async (db) => {
      const { t, member, base, body } = await setup(db);

      const huge = await t.post(base, body({ name: 'x'.repeat(20 * 1024) }), { cookie: member });
      const broken = await t.request('POST', base, '{not json', { cookie: member });

      expect(huge.status).toBe(413);
      expect(broken.status).toBe(400);
    });
  });

  it('a view id of another workspace answers 404 in this workspace', async () => {
    await withTempDatabase(async (db) => {
      const { f, t, member, body } = await setup(db);
      const other = await createWorkspaceFixture(db.orm);
      const otherT = createAuthTestApp(db);
      const otherCookie = (await openSession(db.orm, other.workspaceId, other.members.owner.id))
        .cookie;
      const made = (await (
        await otherT.post(
          `/api/w/${other.workspaceId}/views`,
          { ...body(), teamId: other.teams.eng.id },
          { cookie: otherCookie },
        )
      ).json()) as { view: SavedViewDto };

      const res = await t.request(
        'PATCH',
        `/api/w/${f.workspaceId}/views/${made.view.id}`,
        { name: 'x' },
        { cookie: member },
      );

      expect(res.status).toBe(404);
    });
  });

  it('a person who writes more than 60 times in a minute is answered 429 rate_limited; reads and others are not', async () => {
    await withTempDatabase(async (db) => {
      const { t, member, base, body, cookieOf } = await setup(db);
      const first = (await (await t.post(base, body(), { cookie: member })).json()) as {
        view: SavedViewDto;
      };

      // The create above was the first write; each of these changes nothing and still counts.
      for (let i = 0; i < 59; i += 1) {
        const res = await t.request(
          'PATCH',
          `${base}/${first.view.id}`,
          { name: 'Same' },
          { cookie: member },
        );
        expect(res.status).toBe(200);
      }
      const patch = await t.request(
        'PATCH',
        `${base}/${first.view.id}`,
        { name: 'Same' },
        { cookie: member },
      );
      const create = await t.post(base, body({ name: 'Another' }), { cookie: member });
      const remove = await t.request('DELETE', `${base}/${first.view.id}`, undefined, {
        cookie: member,
      });
      const other = await t.post(base, body({ name: 'From somebody else' }), {
        cookie: await cookieOf('owner'),
      });
      const read = await t.get(base, { cookie: member });
      t.clock.current = new Date(t.clock.current.getTime() + 61_000);
      const later = await t.post(base, body({ name: 'A minute later' }), { cookie: member });

      for (const res of [patch, create, remove]) {
        expect(res.status).toBe(429);
        expect(await res.json()).toMatchObject({ error: 'rate_limited' });
        expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      }
      expect(other.status).toBe(201);
      expect(read.status).toBe(200);
      expect(later.status).toBe(201);
    });
  });
});
