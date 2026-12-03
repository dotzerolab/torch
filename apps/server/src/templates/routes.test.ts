import type { TemplateDto } from '@torch/shared/templates';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { WRITES_PER_MINUTE } from '../issues/http.ts';
import { ISSUE_BODY_LIMIT } from '../issues/routes.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { headerActorResolver, TEST_MEMBER_HEADER } from '../test/header-actor-resolver.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createTemplateRoutes } from './routes.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[templates/routes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

type Who = keyof WorkspaceFixture['members'];
const START = new Date('2026-12-02T10:00:00Z');

describe.skipIf(!databaseUrl)('template routes', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const clock = { at: new Date(START) };
    const app = new Hono().route(
      '/api',
      createTemplateRoutes({
        orm: db.orm,
        auth: headerActorResolver(db.orm),
        now: () => new Date(clock.at),
      }),
    );
    const call = (
      method: string,
      path: string,
      memberId: string | null,
      body?: unknown,
      workspaceId = f.workspaceId,
    ) =>
      app.request(`/api/w/${workspaceId}/templates${path}`, {
        method,
        headers: {
          ...(memberId ? { [TEST_MEMBER_HEADER]: memberId } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body:
          body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
    const as = (who: Who, method: string, path: string, body?: unknown) =>
      call(method, path, f.members[who].id, body);
    const create = async (
      who: Who,
      name: string,
      fields: unknown = {},
      teamId = f.teams.eng.id,
    ) => {
      const res = await as(who, 'POST', '', { name, teamId, fields });
      return { res, template: ((await res.clone().json()) as { template: TemplateDto }).template };
    };
    return { db, f, clock, call, as, create };
  }

  it('POST creates a template: 201 with the template, never cached', async () => {
    const { f, as } = await setup();

    const res = await as('admin', 'POST', '', {
      name: 'Bug report',
      teamId: f.teams.eng.id,
      fields: { priority: 2, dueInDays: 3 },
    });

    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { template } = (await res.json()) as { template: TemplateDto };
    expect(template).toMatchObject({
      teamId: f.teams.eng.id,
      name: 'Bug report',
      fields: { priority: 2, dueInDays: 3 },
    });
  });

  it('GET lists the templates of a team, or of every team the person sees, never cached', async () => {
    const { f, as, create } = await setup();
    await create('owner', 'Eng one');
    await create('owner', 'Ops one', {}, f.teams.ops.id);

    const team = await as('guest', 'GET', `?teamId=${f.teams.eng.id}`);
    const all = await as('member', 'GET', '');

    expect(team.status).toBe(200);
    expect(team.headers.get('cache-control')).toBe('no-store');
    expect(
      ((await team.json()) as { templates: TemplateDto[] }).templates.map((t) => t.name),
    ).toEqual(['Eng one']);
    expect(
      ((await all.json()) as { templates: TemplateDto[] }).templates.map((t) => t.name),
    ).toEqual(['Eng one', 'Ops one']);
  });

  it('PATCH renames and replaces the fields; DELETE answers the id', async () => {
    const { as, create } = await setup();
    const { template } = await create('owner', 'Old', { priority: 1 });

    const patched = await as('admin', 'PATCH', `/${template.id}`, {
      name: 'New',
      fields: { priority: 3 },
    });
    const deleted = await as('owner', 'DELETE', `/${template.id}`);

    expect(patched.status).toBe(200);
    expect(patched.headers.get('cache-control')).toBe('no-store');
    expect(((await patched.json()) as { template: TemplateDto }).template).toMatchObject({
      name: 'New',
      fields: { priority: 3 },
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ id: template.id });
  });

  it('answers 403 to a member who may use but not manage, and 404 to a person who cannot see the team', async () => {
    const { f, as, create } = await setup();
    const { template } = await create('owner', 'Private one', {}, f.teams.ops.id);

    const refused = await as('member', 'POST', '', {
      name: 'X',
      teamId: f.teams.eng.id,
      fields: {},
    });
    const hiddenRead = await as('admin', 'GET', `?teamId=${f.teams.ops.id}`);
    const hiddenWrite = await as('admin', 'PATCH', `/${template.id}`, { name: 'X' });

    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe('forbidden');
    expect(hiddenRead.status).toBe(404);
    expect(hiddenWrite.status).toBe(404);
  });

  it('answers 401 without a session, and for a session of another workspace on this URL', async () => {
    const { db, f, call } = await setup();
    const other = await createWorkspaceFixture(db.orm);

    expect((await call('GET', '', null)).status).toBe(401);
    expect((await call('GET', '', other.members.owner.id)).status).toBe(401);
    expect(
      (
        await call('POST', '', other.members.owner.id, {
          name: 'X',
          teamId: f.teams.eng.id,
          fields: {},
        })
      ).status,
    ).toBe(401);
  });

  it('answers 404 for a malformed workspace id or template id', async () => {
    const { f, call } = await setup();

    expect((await call('GET', '', f.members.owner.id, undefined, 'not-a-uuid')).status).toBe(404);
    expect((await call('PATCH', '/not-a-uuid', f.members.owner.id, { name: 'X' })).status).toBe(
      404,
    );
    expect((await call('DELETE', '/not-a-uuid', f.members.owner.id)).status).toBe(404);
  });

  it.each([
    ['a body that is not JSON', '{"name"'],
    ['no name', { teamId: 'T', fields: {} }],
    ['an unknown key', { name: 'X', teamId: 'T', fields: {}, shared: true }],
  ])('answers 400 invalid_input for %s', async (_name, raw) => {
    const { f, as } = await setup();
    const body =
      typeof raw === 'string'
        ? raw
        : JSON.parse(JSON.stringify(raw).replaceAll('"T"', JSON.stringify(f.teams.eng.id)));

    const res = await as('owner', 'POST', '', body);

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_input');
  });

  it('names the field of an id that cannot be used, and nothing else', async () => {
    const { f, as } = await setup();

    const res = await as('owner', 'POST', '', {
      name: 'X',
      teamId: f.teams.eng.id,
      fields: { stateId: f.states.ops.started.id },
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as {
      error: string;
      message: string;
      details: { field: string };
    };
    expect(json.error).toBe('invalid_input');
    expect(json.details).toEqual({ field: 'fields.stateId' });
    expect(JSON.stringify(json)).not.toContain(f.states.ops.started.id);
  });

  it('answers 409 template_limit for the 51st template', async () => {
    const { db, f, as } = await setup();
    await db.pool.query(
      `insert into issue_template (workspace_id, team_id, name, fields)
       select $1, $2, 'T ' || n, '{}'::jsonb from generate_series(1, 50) as n`,
      [f.workspaceId, f.teams.eng.id],
    );

    const res = await as('owner', 'POST', '', { name: 'Over', teamId: f.teams.eng.id, fields: {} });

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('template_limit');
  });

  describe('body size', () => {
    it('saves a description of 100,000 multi-byte characters, and refuses a body past the issue limit with 413', async () => {
      const { f, as } = await setup();
      const description = '€'.repeat(100_000);
      expect(new TextEncoder().encode(description).length).toBeGreaterThan(64 * 1024);

      const fits = await as('owner', 'POST', '', {
        name: 'Long',
        teamId: f.teams.eng.id,
        fields: { description },
      });
      const patched = await as(
        'owner',
        'PATCH',
        `/${((await fits.json()) as { template: TemplateDto }).template.id}`,
        {
          fields: { description },
        },
      );
      const over = await as('owner', 'POST', '', {
        name: 'Huge',
        teamId: f.teams.eng.id,
        fields: { description: 'x'.repeat(ISSUE_BODY_LIMIT + 1) },
      });

      expect(fits.status).toBe(201);
      expect(patched.status).toBe(200);
      expect(over.status).toBe(413);
      expect(((await over.json()) as { error: string }).error).toBe('invalid_input');
    });
  });

  describe('write budget', () => {
    it('lets 60 writes in a minute through and refuses the 61st with Retry-After; reads are not counted', async () => {
      const { f, as, clock } = await setup();
      expect(WRITES_PER_MINUTE).toBe(60);

      for (let n = 0; n < WRITES_PER_MINUTE; n++) {
        // Every second write is refused for a business reason (400): a refused write still counts.
        const res = await as('owner', 'POST', '', {
          name: `T ${n}`,
          teamId: f.teams.eng.id,
          fields: n % 2 === 0 ? {} : { priority: 9 },
        });
        expect([201, 400], `request ${n + 1}`).toContain(res.status);
      }
      const refused = await as('owner', 'POST', '', {
        name: 'X',
        teamId: f.teams.eng.id,
        fields: {},
      });
      const read = await as('owner', 'GET', '');

      expect(refused.status).toBe(429);
      expect(((await refused.json()) as { error: string }).error).toBe('rate_limited');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(read.status).toBe(200);

      clock.at = new Date(START.getTime() + 61_000);
      expect((await as('owner', 'GET', '')).status).toBe(200);
      expect(
        (await as('owner', 'POST', '', { name: 'Y', teamId: f.teams.eng.id, fields: {} })).status,
      ).toBe(201);
    });
  });
});
