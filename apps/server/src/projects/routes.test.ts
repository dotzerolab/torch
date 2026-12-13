import { describe, expect, it } from 'vitest';
import { createInitiative } from '../initiatives/service.ts';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMilestone } from './milestones.ts';
import { createProject } from './service.ts';
import { postUpdate } from './updates.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[projects/routes.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

type Who = 'owner' | 'admin' | 'member' | 'guest';
type Route = { method: string; path: string; body?: unknown };

function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

describe.skipIf(!databaseUrl)('project and initiative routes', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db);
    const cookies = new Map<Who, string>();
    const cookie = async (who: Who) => {
      let value = cookies.get(who);
      if (!value) {
        value = (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
        cookies.set(who, value);
      }
      return value;
    };
    const owner = await actorOf(db, f, 'owner');
    const base = `/api/w/${f.workspaceId}`;
    const call = async (who: Who, route: Route, headers: Record<string, string> = {}) =>
      t.request(route.method, route.path, route.body, { cookie: await cookie(who), headers });
    return { db, f, t, owner, base, cookie, call };
  }

  /** Every route of the feature, filled with the ids of one project of the private team only. */
  async function routesOf(s: Awaited<ReturnType<typeof setup>>, teamIds: string[]) {
    const { db, f, owner, base } = s;
    const p = got(await createProject(db.orm, owner, { name: 'Hidden', teamIds })).value;
    const m = got(await createMilestone(db.orm, owner, p.id, { name: 'M' })).value;
    const u = got(await postUpdate(db.orm, owner, p.id, { health: 'on_track', body: 'B' })).value;
    const i = got(await createInitiative(db.orm, owner, { name: 'I' })).value;
    const routes: Route[] = [
      { method: 'GET', path: `${base}/projects/${p.id}` },
      { method: 'PATCH', path: `${base}/projects/${p.id}`, body: { name: 'x' } },
      { method: 'POST', path: `${base}/projects/${p.id}/archive` },
      { method: 'POST', path: `${base}/projects/${p.id}/unarchive` },
      { method: 'PUT', path: `${base}/projects/${p.id}/teams/${f.teams.eng.id}` },
      { method: 'DELETE', path: `${base}/projects/${p.id}/teams/${teamIds[0]}` },
      { method: 'PUT', path: `${base}/projects/${p.id}/members`, body: { memberIds: [] } },
      { method: 'GET', path: `${base}/projects/${p.id}/milestones` },
      { method: 'POST', path: `${base}/projects/${p.id}/milestones`, body: { name: 'x' } },
      {
        method: 'PUT',
        path: `${base}/projects/${p.id}/milestones/order`,
        body: { milestoneIds: [m.id] },
      },
      { method: 'PATCH', path: `${base}/milestones/${m.id}`, body: { name: 'x' } },
      { method: 'DELETE', path: `${base}/milestones/${m.id}` },
      { method: 'GET', path: `${base}/projects/${p.id}/updates` },
      {
        method: 'POST',
        path: `${base}/projects/${p.id}/updates`,
        body: { health: 'on_track', body: 'x' },
      },
      { method: 'PATCH', path: `${base}/project-updates/${u.id}`, body: { body: 'x' } },
      { method: 'DELETE', path: `${base}/project-updates/${u.id}` },
      { method: 'GET', path: `${base}/projects/${p.id}/documents` },
    ];
    return { p, m, u, i, routes };
  }

  it('a project of the private team only is 404 on every route for a person who is not in the team, and for a guest', async () => {
    const s = await setup();
    const { routes } = await routesOf(s, [s.f.teams.ops.id]);
    for (const who of ['admin', 'guest'] as const) {
      for (const route of routes) {
        const res = await s.call(who, route);
        const text = await res.text();
        expect(res.status, `${who} ${route.method} ${route.path}: ${text}`).toBe(404);
        expect(JSON.parse(text)).toMatchObject({ error: 'not_found' });
      }
    }
    // The people in the team reach it.
    const read = await s.call('member', routes[0] as Route);
    expect(read.status).toBe(200);
  });

  it('it is absent from the list and from an initiative that links it, for the same people', async () => {
    const s = await setup();
    const { p, i } = await routesOf(s, [s.f.teams.ops.id]);
    const open = got(
      await createProject(s.db.orm, s.owner, { name: 'Open', teamIds: [s.f.teams.eng.id] }),
    ).value;
    const link = await s.call('owner', {
      method: 'PUT',
      path: `${s.base}/initiatives/${i.id}/projects`,
      body: { projectIds: [p.id, open.id] },
    });
    expect(link.status).toBe(200);
    const list = (await (
      await s.call('admin', { method: 'GET', path: `${s.base}/projects` })
    ).json()) as {
      projects: { id: string }[];
    };
    expect(list.projects.map((x) => x.id)).toEqual([open.id]);
    const initiative = await s.call('admin', {
      method: 'GET',
      path: `${s.base}/initiatives/${i.id}`,
    });
    const json = (await initiative.json()) as {
      initiative: { projects: { id: string }[]; rollup: { projectCount: number } };
    };
    expect(json.initiative.projects.map((x) => x.id)).toEqual([open.id]);
    expect(json.initiative.rollup.projectCount).toBe(1);
    expect(JSON.stringify(json)).not.toContain(p.id);
    const listed = await (
      await s.call('admin', { method: 'GET', path: `${s.base}/initiatives` })
    ).text();
    expect(listed).not.toContain(p.id);
  });

  it('a project seen through one of two teams answers its readers and 403s an edit', async () => {
    const s = await setup();
    const { routes } = await routesOf(s, [s.f.teams.eng.id, s.f.teams.ops.id]);
    const read = await s.call('admin', routes[0] as Route);
    expect(read.status).toBe(200);
    expect(((await read.json()) as { project: { canEdit: boolean } }).project.canEdit).toBe(false);
    const patch = await s.call('admin', routes[1] as Route);
    expect(patch.status).toBe(403);
  });

  it('a project, milestone, update or initiative id of another workspace is 404 for every role', async () => {
    const s = await setup();
    const other = await createWorkspaceFixture(s.db.orm);
    const otherOwner = await actorOf(s.db, other, 'owner');
    const p = got(
      await createProject(s.db.orm, otherOwner, {
        name: 'Elsewhere',
        teamIds: [other.teams.eng.id],
      }),
    ).value;
    const m = got(await createMilestone(s.db.orm, otherOwner, p.id, { name: 'M' })).value;
    const u = got(
      await postUpdate(s.db.orm, otherOwner, p.id, { health: 'on_track', body: 'B' }),
    ).value;
    const i = got(await createInitiative(s.db.orm, otherOwner, { name: 'I' })).value;
    const routes: Route[] = [
      { method: 'GET', path: `${s.base}/projects/${p.id}` },
      { method: 'PATCH', path: `${s.base}/projects/${p.id}`, body: { name: 'x' } },
      { method: 'GET', path: `${s.base}/projects/${p.id}/milestones` },
      { method: 'PATCH', path: `${s.base}/milestones/${m.id}`, body: { name: 'x' } },
      { method: 'DELETE', path: `${s.base}/milestones/${m.id}` },
      { method: 'GET', path: `${s.base}/projects/${p.id}/updates` },
      { method: 'PATCH', path: `${s.base}/project-updates/${u.id}`, body: { body: 'x' } },
      { method: 'GET', path: `${s.base}/projects/${p.id}/documents` },
      { method: 'GET', path: `${s.base}/initiatives/${i.id}` },
      { method: 'PATCH', path: `${s.base}/initiatives/${i.id}`, body: { name: 'x' } },
    ];
    for (const who of ['owner', 'admin', 'member'] as const) {
      for (const route of routes) {
        const res = await s.call(who, route);
        expect(res.status, `${who} ${route.method} ${route.path}`).toBe(404);
      }
    }
  });

  it('a service token is refused on every route (the integrator API is the only door for a token)', async () => {
    const s = await setup();
    const token = await makeServiceToken(s.db, s.f);
    const { routes, i } = await routesOf(s, [s.f.teams.eng.id]);
    const all: Route[] = [
      ...routes,
      { method: 'GET', path: `${s.base}/projects` },
      {
        method: 'POST',
        path: `${s.base}/projects`,
        body: { name: 'x', teamIds: [s.f.teams.eng.id] },
      },
      { method: 'GET', path: `${s.base}/initiatives` },
      { method: 'POST', path: `${s.base}/initiatives`, body: { name: 'x' } },
      { method: 'GET', path: `${s.base}/initiatives/${i.id}` },
      { method: 'PATCH', path: `${s.base}/initiatives/${i.id}`, body: { name: 'x' } },
      { method: 'PUT', path: `${s.base}/initiatives/${i.id}/projects`, body: { projectIds: [] } },
      { method: 'POST', path: `${s.base}/initiatives/${i.id}/archive` },
      { method: 'POST', path: `${s.base}/initiatives/${i.id}/unarchive` },
    ];
    for (const route of all) {
      // From the app's own origin, so that only the credential decides: a token is no session.
      const res = await s.t.request(route.method, route.path, route.body, {
        headers: { authorization: `Bearer ${token.secret}` },
      });
      expect(res.status, `${route.method} ${route.path}`).toBe(401);
    }
  });

  it('create answers 201 with the project and a transaction id; the same Idempotency-Key replays it', async () => {
    const s = await setup();
    const route: Route = {
      method: 'POST',
      path: `${s.base}/projects`,
      body: { name: 'Launch', teamIds: [s.f.teams.eng.id], status: 'planned' },
    };
    const first = await s.call('member', route, { 'idempotency-key': 'p-1' });
    expect(first.status).toBe(201);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    const created = (await first.json()) as {
      project: { id: string; name: string; status: string; canEdit: boolean };
      txid: number;
    };
    expect(created.project).toMatchObject({ name: 'Launch', status: 'planned', canEdit: true });
    expect(Number.isInteger(created.txid)).toBe(true);
    const again = await s.call('member', route, { 'idempotency-key': 'p-1' });
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(((await again.json()) as { project: { id: string } }).project.id).toBe(
      created.project.id,
    );
    const other = await s.call(
      'member',
      { ...route, body: { ...(route.body as object), name: 'Other' } },
      { 'idempotency-key': 'p-1' },
    );
    expect(other.status).toBe(422);
    expect(((await other.json()) as { error: string }).error).toBe('idempotency_key_reused');
    const bad = await s.call('member', route, { 'idempotency-key': 'has space' });
    expect(bad.status).toBe(400);
  });

  it('a change answers { txid }, a create of a milestone, update and initiative answers 201 with its object', async () => {
    const s = await setup();
    const p = got(
      await createProject(s.db.orm, s.owner, { name: 'P', teamIds: [s.f.teams.eng.id] }),
    ).value;
    const patch = await s.call('member', {
      method: 'PATCH',
      path: `${s.base}/projects/${p.id}`,
      body: { name: 'New' },
    });
    expect(patch.status).toBe(200);
    expect(await patch.json()).toEqual({ txid: expect.any(Number) });
    const ms = await s.call('member', {
      method: 'POST',
      path: `${s.base}/projects/${p.id}/milestones`,
      body: { name: 'M1', targetDate: '2027-02-01' },
    });
    expect(ms.status).toBe(201);
    expect(
      ((await ms.json()) as { milestone: { name: string; targetDate: string } }).milestone,
    ).toMatchObject({ name: 'M1', targetDate: '2027-02-01' });
    const up = await s.call('member', {
      method: 'POST',
      path: `${s.base}/projects/${p.id}/updates`,
      body: { health: 'at_risk', body: 'Behind' },
    });
    expect(up.status).toBe(201);
    expect(((await up.json()) as { update: { health: string } }).update.health).toBe('at_risk');
    const ini = await s.call('admin', {
      method: 'POST',
      path: `${s.base}/initiatives`,
      body: { name: 'Goal' },
    });
    expect(ini.status).toBe(201);
    expect(((await ini.json()) as { initiative: { name: string } }).initiative.name).toBe('Goal');
    const detail = (await (
      await s.call('member', { method: 'GET', path: `${s.base}/projects/${p.id}` })
    ).json()) as { project: { health: string; name: string; content: string } };
    expect(detail.project).toMatchObject({ health: 'at_risk', name: 'New', content: '' });
  });

  it('list validates its query and pages', async () => {
    const s = await setup();
    for (const name of ['A', 'B', 'C']) {
      got(await createProject(s.db.orm, s.owner, { name, teamIds: [s.f.teams.eng.id] }));
    }
    const page = await s.call('member', { method: 'GET', path: `${s.base}/projects?limit=2` });
    const first = (await page.json()) as {
      projects: { id: string; content?: string }[];
      nextCursor: string | null;
    };
    expect(first.projects).toHaveLength(2);
    expect(first.projects[0]).not.toHaveProperty('content');
    const next = (await (
      await s.call('member', {
        method: 'GET',
        path: `${s.base}/projects?limit=2&cursor=${first.nextCursor}`,
      })
    ).json()) as { projects: unknown[]; nextCursor: string | null };
    expect(next.projects).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    for (const bad of [
      'status=done',
      'limit=0',
      'limit=201',
      'limit=abc',
      'cursor=nope',
      'leadId=x',
    ]) {
      const res = await s.call('member', { method: 'GET', path: `${s.base}/projects?${bad}` });
      expect(res.status, bad).toBe(400);
    }
  });

  it('a body that is too large is 413 and one that is not JSON is 400', async () => {
    const s = await setup();
    const big = await s.call('member', {
      method: 'POST',
      path: `${s.base}/projects`,
      body: { name: 'x', teamIds: [s.f.teams.eng.id], content: 'y'.repeat(600 * 1024) },
    });
    expect(big.status).toBe(413);
    const text = await s.t.request('POST', `${s.base}/projects`, '{not json', {
      cookie: await s.cookie('member'),
    });
    expect(text.status).toBe(400);
  });

  it('a member who writes more than 60 times in a minute is answered 429 with Retry-After; the initiative routes share the budget', async () => {
    const s = await setup();
    const p = got(
      await createProject(s.db.orm, s.owner, { name: 'P', teamIds: [s.f.teams.eng.id] }),
    ).value;
    const route: Route = {
      method: 'PATCH',
      path: `${s.base}/projects/${p.id}`,
      body: { name: 'P' },
    };
    for (let n = 0; n < 59; n++) {
      expect((await s.call('admin', route)).status).toBe(200);
    }
    const initiative = await s.call('admin', {
      method: 'POST',
      path: `${s.base}/initiatives`,
      body: { name: 'Goal' },
    });
    expect(initiative.status).toBe(201);
    const slowed = await s.call('admin', route);
    expect(slowed.status).toBe(429);
    expect(Number(slowed.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await slowed.json()) as { error: string }).error).toBe('rate_limited');
    // Reads and other people are not slowed.
    expect(
      (await s.call('admin', { method: 'GET', path: `${s.base}/projects/${p.id}` })).status,
    ).toBe(200);
    expect((await s.call('member', route)).status).toBe(200);
  });
});
