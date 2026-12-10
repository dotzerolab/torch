import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { team } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createCycleRoutes } from '../cycles/routes.ts';
import { createInitiativeRoutes } from '../initiatives/routes.ts';
import { createProjectRoutes } from '../projects/routes.ts';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
  withTempDatabase,
} from '../test/fixtures.ts';
import { createTriageRoutes } from '../triage/routes.ts';
import { createPlanningRoutes } from './routes.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[planning/routes.test] SKIPPED the planning route tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

type Who = keyof WorkspaceFixture['members'];

describe('planningRoutes', () => {
  it('mounts four routers, and app.ts has one extra route line for them', () => {
    const deps = { orm: {} as never, auth: {} as never };
    for (const make of [
      createCycleRoutes,
      createProjectRoutes,
      createInitiativeRoutes,
      createTriageRoutes,
    ]) {
      expect(make(deps)).toBeInstanceOf(Hono);
    }
    expect(createPlanningRoutes(deps)).toBeInstanceOf(Hono);
    const app = readFileSync(fileURLToPath(new URL('../app.ts', import.meta.url)), 'utf8');
    expect(app.match(/createPlanningRoutes\(/g)).toHaveLength(1);
    expect(app.match(/planning\/routes\.ts/g)).toHaveLength(1);
  });
});

describe.skipIf(!databaseUrl)('team settings routes', () => {
  it('answer 401 without a cookie, with a garbage cookie and with a cookie of another workspace', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = createAuthTestApp(db);
      const other = await createWorkspaceFixture(db.orm);
      const foreign = await openSession(db.orm, other.workspaceId, other.members.owner.id);
      const path = `/api/w/${f.workspaceId}/teams/${f.teams.eng.id}/settings`;
      for (const cookie of [undefined, 'sid=not-a-token', foreign.cookie]) {
        expect((await t.request('GET', path, undefined, { cookie })).status).toBe(401);
        expect((await t.request('PATCH', path, { cycleWeeks: 3 }, { cookie })).status).toBe(401);
      }
    });
  });

  it('read and change the settings; every answer is no-store', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = createAuthTestApp(db);
      const as = async (who: Who) =>
        (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
      const path = `/api/w/${f.workspaceId}/teams/${f.teams.eng.id}/settings`;

      const patched = await t.request(
        'PATCH',
        path,
        { cycleWeeks: 3, timezone: 'Europe/Rome' },
        { cookie: await as('admin') },
      );
      expect(patched.status).toBe(200);
      expect(patched.headers.get('cache-control')).toBe('no-store');
      expect(await patched.json()).toEqual({ txid: expect.any(Number) });

      for (const who of ['owner', 'member', 'guest'] as const) {
        const read = await t.request('GET', path, undefined, { cookie: await as(who) });
        expect(read.status, who).toBe(200);
        expect(read.headers.get('cache-control')).toBe('no-store');
        expect(await read.json()).toEqual({
          settings: expect.objectContaining({ cycleWeeks: 3, timezone: 'Europe/Rome' }),
        });
      }
    });
  });

  it('answer 403 to a member and a guest of the team, 404 outside a private team, 422 and 400 for bad bodies', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = createAuthTestApp(db);
      const as = async (who: Who) =>
        (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
      const eng = `/api/w/${f.workspaceId}/teams/${f.teams.eng.id}/settings`;
      const ops = `/api/w/${f.workspaceId}/teams/${f.teams.ops.id}/settings`;

      for (const who of ['member', 'guest'] as const) {
        const res = await t.request('PATCH', eng, { cycleWeeks: 4 }, { cookie: await as(who) });
        expect(res.status, who).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'forbidden' });
      }
      const hidden = await t.request(
        'PATCH',
        ops,
        { cycleWeeks: 4 },
        { cookie: await as('admin') },
      );
      expect(hidden.status).toBe(404);
      expect((await t.request('GET', ops, undefined, { cookie: await as('guest') })).status).toBe(
        404,
      );

      const owner = await as('owner');
      const zone = await t.request('PATCH', eng, { timezone: 'Mars/Base' }, { cookie: owner });
      expect(zone.status).toBe(422);
      expect(await zone.json()).toMatchObject({ error: 'invalid_timezone' });
      expect((await t.request('PATCH', eng, { cycleWeeks: 9 }, { cookie: owner })).status).toBe(
        400,
      );
      expect((await t.request('PATCH', eng, { nope: true }, { cookie: owner })).status).toBe(400);
      expect((await t.request('PATCH', eng, {}, { cookie: owner })).status).toBe(400);

      const [row] = await db.orm.select().from(team).where(eq(team.id, f.teams.eng.id));
      expect(row?.cycleWeeks).toBe(2);
      expect(row?.timezone).toBe('UTC');
    });
  });

  it('answer 404 for a team id of another workspace, for every role', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);
      const t = createAuthTestApp(db);
      const path = `/api/w/${a.workspaceId}/teams/${b.teams.eng.id}/settings`;
      for (const who of ['owner', 'admin', 'member', 'guest'] as const) {
        const { cookie } = await openSession(db.orm, a.workspaceId, a.members[who].id);
        expect((await t.request('GET', path, undefined, { cookie })).status, who).toBe(404);
        expect((await t.request('PATCH', path, { cycleWeeks: 3 }, { cookie })).status, who).toBe(
          404,
        );
      }
    });
  });
});
