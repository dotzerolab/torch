import type { MentionCandidateDto } from '@torch/shared/mentions';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { headerActorResolver, TEST_MEMBER_HEADER } from '../test/header-actor-resolver.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMentionRoutes, MENTION_READS_PER_MINUTE } from './routes.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mentions/routes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

type Who = keyof WorkspaceFixture['members'];
const START = new Date('2026-12-02T10:00:00Z');

describe.skipIf(!databaseUrl)('mention candidate route', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db: Db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const clock = { at: new Date(START) };
    const app = new Hono().route(
      '/api',
      createMentionRoutes({
        orm: db.orm,
        auth: headerActorResolver(db.orm),
        now: () => new Date(clock.at),
      }),
    );
    const get = (workspaceId: string, memberId: string | null, teamId: string) =>
      app.request(`/api/w/${workspaceId}/teams/${teamId}/mention-candidates`, {
        headers: memberId ? { [TEST_MEMBER_HEADER]: memberId } : {},
      });
    const as = (who: Who, teamId: string) => get(f.workspaceId, f.members[who].id, teamId);
    return { db, f, clock, get, as };
  }

  it('answers the people of a public team, never cached', async () => {
    const { f, as } = await setup();

    const res = await as('member', f.teams.eng.id);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as { members: MentionCandidateDto[] };
    expect(json.members.map((person) => person.handle)).toEqual([
      'admin',
      'guest',
      'member',
      'outsider',
      'owner',
    ]);
  });

  it('carries no email, role or time zone', async () => {
    const { f, as } = await setup();

    const text = await (await as('owner', f.teams.eng.id)).text();

    expect(text).not.toContain('example.test');
    expect(text).not.toContain('email');
    expect(text).not.toContain('role');
    expect(text).not.toContain('timezone');
  });

  it('answers 401 without a session, and for a session of another workspace on this URL', async () => {
    const { db, f, get } = await setup();
    const other = await createWorkspaceFixture(db.orm);

    const anonymous = await get(f.workspaceId, null, f.teams.eng.id);
    const foreign = await get(f.workspaceId, other.members.owner.id, f.teams.eng.id);

    expect(anonymous.status).toBe(401);
    expect(foreign.status).toBe(401);
  });

  it('answers 404 for a malformed workspace id and for a malformed team id', async () => {
    const { f, get } = await setup();

    expect((await get('not-a-uuid', f.members.owner.id, f.teams.eng.id)).status).toBe(404);
    expect((await get(f.workspaceId, f.members.owner.id, 'not-a-uuid')).status).toBe(404);
  });

  it('answers the same 404 for a team the person cannot see and for one that does not exist', async () => {
    const { f, as } = await setup();

    const hidden = await as('admin', f.teams.ops.id);
    const missing = await as('admin', '99999999-9999-4999-8999-999999999999');

    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());
  });

  it('answers 404 for a team of another workspace', async () => {
    const { db, as } = await setup();
    const other = await createWorkspaceFixture(db.orm);

    expect((await as('owner', other.teams.eng.id)).status).toBe(404);
  });

  describe('rate limit', () => {
    it('lets 120 reads in a minute through and refuses the 121st with Retry-After', async () => {
      const { f, as } = await setup();
      expect(MENTION_READS_PER_MINUTE).toBe(120);

      for (let n = 0; n < MENTION_READS_PER_MINUTE; n++) {
        const ok = await as('member', f.teams.eng.id);
        expect(ok.status, `request ${n + 1}`).toBe(200);
      }
      const refused = await as('member', f.teams.eng.id);

      expect(refused.status).toBe(429);
      expect(((await refused.json()) as { error: string }).error).toBe('rate_limited');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(refused.headers.get('cache-control')).toBe('no-store');
    });

    it('counts per member, and starts again when the minute is over', async () => {
      const { f, as, clock } = await setup();
      for (let n = 0; n < MENTION_READS_PER_MINUTE; n++) await as('member', f.teams.eng.id);
      expect((await as('member', f.teams.eng.id)).status).toBe(429);

      expect((await as('owner', f.teams.eng.id)).status).toBe(200);
      clock.at = new Date(START.getTime() + 61_000);
      expect((await as('member', f.teams.eng.id)).status).toBe(200);
    });
  });
});
