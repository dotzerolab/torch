// A team that is being moved in from another tool is held: it takes no new issue (so an identifier can never clash with
// the ones the import brings) and its cycles stand still (so no rollover fights the next import). Everything else goes on.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cycle,
  cycleDay,
  event,
  idempotencyKey,
  issue,
  issueActivity,
  team,
} from '@torch/shared/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { completeCycle } from '../cycles/service.ts';
import { tickCycles, tickTeam } from '../cycles/tick.ts';
import type { Db } from '../db.ts';
import { createIssue } from '../issues/create-issue.ts';
import { ISSUE_ERROR_CODES } from '../issues/errors.ts';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness } from '../test/v1-harness.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[import/hold.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const MESSAGE =
  'This team is still being moved. Create the issue in the old tool until the move is finished.';
const at = (value: string) => new Date(value);

describe.skipIf(!databaseUrl)('a team that is being moved', () => {
  const getDb = useSharedDatabase();
  const harness = createV1Harness(getDb);
  let serial = 0;

  const hold = (db: Db, teamId: string, value: 'linear' | null = 'linear') =>
    db.orm.update(team).set({ movingFrom: value }).where(eq(team.id, teamId));

  const counterOf = async (db: Db, teamId: string) =>
    (await db.orm.select().from(team).where(eq(team.id, teamId)))[0]?.issueCounter;

  /** What a refused create must leave untouched: the counter, the issues, the history and the feed. */
  async function footprint(db: Db, workspaceId: string, teamId: string) {
    const count = async (table: 'issue' | 'issue_activity' | 'event') => {
      const { rows } = await db.pool.query(
        `select count(*)::int as n from ${table} where workspace_id = $1`,
        [workspaceId],
      );
      return rows[0].n as number;
    };
    return {
      counter: await counterOf(db, teamId),
      issues: await count('issue'),
      activity: await count('issue_activity'),
      events: await count('event'),
    };
  }

  async function held() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await freshTeam(db, f, `H${++serial}`);
    await makeIssue(db, f, made.team.id, 'Before the move');
    await hold(db, made.team.id);
    return { db, f, ...made };
  }

  describe('creating an issue', () => {
    it('is refused through the service, with 409 team_moving, and uses no number', async () => {
      const { db, f, team: t } = await held();
      const before = await footprint(db, f.workspaceId, t.id);

      const result = await createIssue(db.orm, await actorOf(db, f, 'member'), {
        teamId: t.id,
        title: 'Too late',
      });

      expect(result).toEqual({
        ok: false,
        error: { code: 'team_moving', status: 409, message: MESSAGE },
      });
      expect(await footprint(db, f.workspaceId, t.id)).toEqual(before);
      expect(before.counter).toBe(1);
    });

    it('is refused for every role that may create, owner and guest included', async () => {
      const { db, f, team: t } = await held();
      for (const who of ['owner', 'admin', 'member', 'guest'] as const) {
        const result = await createIssue(db.orm, await actorOf(db, f, who), {
          teamId: t.id,
          title: `By ${who}`,
        });
        expect(result.ok, who).toBe(false);
        if (!result.ok) expect(result.error.code, who).toBe('team_moving');
      }
      expect(await counterOf(db, t.id)).toBe(1);
    });

    it('is refused through the web route, and the next number is still the next one after the hold', async () => {
      const { db, f, team: t } = await held();
      const app = createAuthTestApp(db);
      const cookie = (await openSession(db.orm, f.workspaceId, f.members.member.id)).cookie;
      const path = `/api/w/${f.workspaceId}/issues`;

      const refused = await app.post(path, { teamId: t.id, title: 'Over HTTP' }, { cookie });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'team_moving', message: MESSAGE });
      expect(refused.headers.get('cache-control')).toBe('no-store');

      await hold(db, t.id, null);
      const accepted = await app.post(path, { teamId: t.id, title: 'After' }, { cookie });
      expect(accepted.status).toBe(201);
      expect(((await accepted.json()) as { issue: { number: number } }).issue.number).toBe(2);
    });

    it('is refused through /api/v1, which lists the code for the operation', async () => {
      const s = await harness.setup();
      await hold(s.db, s.f.teams.eng.id);
      const before = await footprint(s.db, s.f.workspaceId, s.f.teams.eng.id);

      const answer = await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'Over the API' },
        key: `hold-${++serial}`,
      });

      expect(answer.status).toBe(409);
      expect(answer.json).toEqual({ error: 'team_moving', message: MESSAGE });
      expect(answer.operation?.errors).toContain('team_moving');
      expect(await footprint(s.db, s.f.workspaceId, s.f.teams.eng.id)).toEqual(before);
      harness.assertRecorded();
    });

    it('answers a person who cannot see the team 404, as before: the hold is not a way to find a private team', async () => {
      const db = getDb();
      const f = await createWorkspaceFixture(db.orm);
      await hold(db, f.teams.ops.id);
      // OPS is private; the admin is not in it, the outsider is nowhere.
      for (const who of ['admin', 'guest', 'outsider'] as const) {
        const result = await createIssue(db.orm, await actorOf(db, f, who), {
          teamId: f.teams.ops.id,
          title: 'Hidden',
        });
        expect(result, who).toMatchObject({ ok: false, error: { code: 'not_found', status: 404 } });
      }
      const member = await createIssue(db.orm, await actorOf(db, f, 'member'), {
        teamId: f.teams.ops.id,
        title: 'Visible',
      });
      expect(member).toMatchObject({ ok: false, error: { code: 'team_moving' } });
    });

    it('a create made before the hold still answers when it is replayed with its key', async () => {
      const db = getDb();
      const f = await createWorkspaceFixture(db.orm);
      const made = await freshTeam(db, f, `H${++serial}`);
      const actor = await actorOf(db, f, 'member');
      const input = { teamId: made.team.id, title: 'Before the hold' };

      const first = await createIssue(db.orm, actor, input, { idempotencyKey: 'replay-1' });
      expect(first.ok).toBe(true);
      await hold(db, made.team.id);

      const again = await createIssue(db.orm, actor, input, { idempotencyKey: 'replay-1' });
      expect(again).toMatchObject({ ok: true, replayed: true });
      if (first.ok && again.ok) expect(again.body.issue.id).toBe(first.body.issue.id);
      // A new key is a new create, and is refused; the refused one keeps no key.
      const other = await createIssue(db.orm, actor, input, { idempotencyKey: 'replay-2' });
      expect(other).toMatchObject({ ok: false, error: { code: 'team_moving' } });
      const keys = await db.orm
        .select()
        .from(idempotencyKey)
        .where(eq(idempotencyKey.workspaceId, f.workspaceId));
      expect(keys.map((k) => k.key)).toEqual(['replay-1']);
    });

    it('is refused when the hold starts while the create is waiting for the team row, and uses no number', async () => {
      const { db, f, team: t } = await held();
      await hold(db, t.id, null);
      const before = await footprint(db, f.workspaceId, t.id);

      // Another transaction takes the hold and keeps the team row locked, so the create can read the team (not held yet)
      // but cannot take its number until the hold has been committed.
      const client = await db.pool.connect();
      try {
        await client.query('begin');
        await client.query("update team set moving_from = 'linear' where id = $1", [t.id]);
        const racing = createIssue(db.orm, await actorOf(db, f, 'member'), {
          teamId: t.id,
          title: 'Racing the hold',
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        await client.query('commit');

        expect(await racing).toMatchObject({ ok: false, error: { code: 'team_moving' } });
      } finally {
        client.release();
      }
      expect(await footprint(db, f.workspaceId, t.id)).toEqual(before);
    });

    it('works again, with the next number, once the hold is lifted', async () => {
      const { db, f, team: t } = await held();
      await hold(db, t.id, null);
      const result = await createIssue(db.orm, await actorOf(db, f, 'member'), {
        teamId: t.id,
        title: 'Free again',
      });
      expect(result).toMatchObject({ ok: true, body: { issue: { number: 2 } } });
    });

    it('does not hold the other teams of the workspace', async () => {
      const { db, f } = await held();
      const result = await createIssue(db.orm, await actorOf(db, f, 'member'), {
        teamId: f.teams.eng.id,
        title: 'Elsewhere',
      });
      expect(result.ok).toBe(true);
    });
  });

  describe('everything else', () => {
    it('edits, comments and files still work on an issue of a held team', async () => {
      const { db, f, team: t } = await held();
      const [existing] = await db.orm.select().from(issue).where(eq(issue.teamId, t.id));
      if (!existing) throw new Error('no issue');
      const app = createAuthTestApp(db);
      const cookie = (await openSession(db.orm, f.workspaceId, f.members.member.id)).cookie;
      const base = `/api/w/${f.workspaceId}`;

      const edited = await app.request(
        'PATCH',
        `${base}/issues/${existing.id}`,
        { title: 'Edited while held' },
        { cookie },
      );
      expect(edited.status).toBe(200);
      const commented = await app.post(
        `${base}/issues/${existing.id}/comments`,
        { body: 'Comment while held' },
        { cookie },
      );
      expect(commented.status).toBe(201);
      const [after] = await db.orm.select().from(issue).where(eq(issue.id, existing.id));
      expect(after?.title).toBe('Edited while held');
      expect(await counterOf(db, t.id)).toBe(1);
    });
  });

  describe('the cycle tick', () => {
    const cyclingTeam = async () => {
      const db = getDb();
      const f = await createWorkspaceFixture(db.orm);
      const made = await freshTeam(db, f, `K${++serial}`);
      await db.orm
        .update(team)
        .set({ cyclesEnabled: true, cycleWeeks: 1 })
        .where(eq(team.id, made.team.id));
      const tick = (now: string) =>
        tickCycles(db.orm, at(now), { teamIds: [made.team.id], log: () => {} });
      return { db, f, ...made, tick };
    };
    const ZERO = { teams: 0, started: 0, closed: 0, created: 0, rolledOver: 0, days: 0 };

    const cyclesOf = (db: Db, teamId: string) =>
      db.orm.select().from(cycle).where(eq(cycle.teamId, teamId)).orderBy(asc(cycle.number));

    async function state(db: Db, f: WorkspaceFixture, teamId: string) {
      const { rows } = await db.pool.query(
        `select (select count(*) from event where workspace_id = $1 and type like 'cycle.%')::int as events,
                (select count(*) from issue_activity where workspace_id = $1)::int as activity,
                (select count(*) from cycle_day where team_id = $2)::int as days`,
        [f.workspaceId, teamId],
      );
      return { cycles: await cyclesOf(db, teamId), ...rows[0] };
    }

    it('neither starts, closes, rolls over nor plans a held team, and catches up once after the hold ends', async () => {
      const w = await cyclingTeam();
      // Three weekly cycles exist; the first one runs from Monday 2027-04-12, with an unfinished issue in it.
      await w.tick('2027-04-07T10:00:00Z');
      await w.tick('2027-04-12T00:00:00Z');
      const [c1] = await cyclesOf(w.db, w.team.id);
      if (!c1) throw new Error('no cycle');
      const open = await makeIssue(w.db, w.f, w.team.id, 'Unfinished', {
        stateId: w.stateId('started'),
      });
      await w.db.orm.update(issue).set({ cycleId: c1.id }).where(eq(issue.id, open.id));

      await hold(w.db, w.team.id);
      const frozen = await state(w.db, w.f, w.team.id);

      // The end of cycle 1, a day inside the next one, and two weeks later: nothing moves at any of them.
      for (const now of ['2027-04-19T00:00:00Z', '2027-04-20T12:00:00Z', '2027-05-03T00:00:00Z']) {
        expect(await w.tick(now), now).toEqual(ZERO);
        expect(await state(w.db, w.f, w.team.id), now).toEqual(frozen);
      }
      const [still] = await w.db.orm.select().from(issue).where(eq(issue.id, open.id));
      expect(still?.cycleId).toBe(c1.id);

      // A team with cycles on and no cycle yet gets none either.
      const bare = await cyclingTeam();
      await hold(bare.db, bare.team.id);
      expect(await bare.tick('2027-04-07T10:00:00Z')).toEqual(ZERO);
      expect(await cyclesOf(bare.db, bare.team.id)).toEqual([]);

      // The hold ends: the next tick closes what is over, once, and moves the issue once.
      await hold(w.db, w.team.id, null);
      const caught = await w.tick('2027-05-03T00:00:00Z');
      expect(caught.closed).toBeGreaterThanOrEqual(1);
      expect(caught.rolledOver).toBe(1);
      const [moved] = await w.db.orm.select().from(issue).where(eq(issue.id, open.id));
      expect(moved?.cycleId).not.toBe(c1.id);
      const closedC1 = (await cyclesOf(w.db, w.team.id)).find((c) => c.id === c1.id);
      expect(closedC1?.completedAt).not.toBeNull();
      const completions = await w.db.orm
        .select()
        .from(event)
        .where(and(eq(event.workspaceId, w.f.workspaceId), eq(event.type, 'cycle.completed')));
      expect(completions.filter((e) => e.subjectId === c1.id)).toHaveLength(1);
      const moves = await w.db.orm
        .select()
        .from(issueActivity)
        .where(and(eq(issueActivity.issueId, open.id), eq(issueActivity.field, 'cycleId')));
      expect(moves).toHaveLength(1);

      // And a second tick at the same instant has nothing left to do.
      expect(await w.tick('2027-05-03T00:00:00Z')).toEqual(ZERO);
    });

    it('a team that was held between the list of due teams and the lock is skipped under the lock', async () => {
      const w = await cyclingTeam();
      await w.tick('2027-04-07T10:00:00Z');
      await w.tick('2027-04-12T00:00:00Z');
      await hold(w.db, w.team.id);
      const frozen = await state(w.db, w.f, w.team.id);

      const counts = await w.db.orm.transaction((tx) =>
        tickTeam(tx, w.team.id, at('2027-04-19T00:00:00Z')),
      );

      expect(counts).toBeNull();
      expect(await state(w.db, w.f, w.team.id)).toEqual(frozen);
    });

    it('completing a cycle by hand on a held team is 409 team_moving, whatever the state of the cycle', async () => {
      const w = await cyclingTeam();
      await w.tick('2027-04-07T10:00:00Z');
      await w.tick('2027-04-12T00:00:00Z');
      const [running, upcoming] = await cyclesOf(w.db, w.team.id);
      if (!running || !upcoming) throw new Error('cycles missing');
      await hold(w.db, w.team.id);
      const frozen = await state(w.db, w.f, w.team.id);
      const owner = await actorOf(w.db, w.f, 'owner');

      for (const id of [running.id, upcoming.id]) {
        const done = await completeCycle(w.db.orm, owner, id, {
          now: at('2027-04-14T00:00:00Z'),
          idempotencyKey: `held-${id}`,
        });
        expect(done).toEqual({ ok: false, code: 'team_moving', status: 409 });
      }
      expect(await state(w.db, w.f, w.team.id)).toEqual(frozen);
      expect(
        await w.db.orm
          .select()
          .from(idempotencyKey)
          .where(eq(idempotencyKey.workspaceId, w.f.workspaceId)),
      ).toEqual([]);

      await hold(w.db, w.team.id, null);
      const free = await completeCycle(w.db.orm, owner, running.id, {
        now: at('2027-04-14T00:00:00Z'),
      });
      expect(free.ok).toBe(true);
    });

    it('does not record the days of a held cycle either', async () => {
      const w = await cyclingTeam();
      await w.tick('2027-04-07T10:00:00Z');
      await w.tick('2027-04-12T00:00:00Z');
      await hold(w.db, w.team.id);
      await w.tick('2027-04-16T00:00:00Z');
      expect(await w.db.orm.select().from(cycleDay).where(eq(cycleDay.teamId, w.team.id))).toEqual(
        [],
      );
    });
  });
});

describe('the code', () => {
  it('lists team_moving among the refusals of the issue API', () => {
    expect(ISSUE_ERROR_CODES).toContain('team_moving');
  });
});

describe('who gives an issue a number', () => {
  // The hold works because one place takes the number of an issue, under the team row's lock, and checks it first. A file
  // that starts to use the counter, or to insert into `issue`, would be a way round it: this test fails until the file is
  // named here with the reason it does not need the hold, or until it goes through `createIssue`.
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const SKIP = new Set(['node_modules', 'dist', 'migrations', '.git', 'e2e', 'coverage']);

  // Tests and their helpers build rows by hand; only code that runs in the server (or a script) can be a way round.
  const isTestCode = (path: string) =>
    /\.test\.tsx?$/.test(path) ||
    /test-helpers\.ts$/.test(path) ||
    path.includes(`${join('apps', 'server', 'src', 'test')}/`);

  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      if (SKIP.has(name)) return [];
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx)$/.test(name) && !isTestCode(path) ? [path] : [];
    });

  const COUNTER = /\bissueCounter\b|\bissue_counter\b/;
  const INSERTS_ISSUES = /\.insert\(\s*issue\s*\)|insert\s+into\s+"?issue"?\s*[\s(]/i;

  const COUNTER_USERS: Record<string, string> = {
    'apps/server/src/issues/create-issue.ts':
      'the one place that gives an issue a number: checks the hold first, and takes the number only if the team is not held',
    'apps/server/src/db/seed.ts':
      'the development seed: it makes new teams, which no import can hold',
    'apps/server/src/cli/seed-perf.ts':
      'the load-test seed: it makes new teams, which no import can hold',
    'apps/server/src/import/write/issues.ts':
      'the import itself: it makes the team it holds and raises the counter to the highest number the source ever used, so the first issue made after the hold ends cannot take one',
    'packages/shared/src/db/schema.ts': 'the column itself',
  };
  const ISSUE_INSERTERS: Record<string, string> = {
    'apps/server/src/issues/create-issue.ts': 'see above',
    'apps/server/src/db/seed.ts': 'see above',
    'apps/server/src/cli/seed-perf.ts': 'see above',
    'apps/server/src/import/write/issues.ts':
      "the import itself: the numbers are the source's own, in a team that is held, so nothing here can give one a person is waiting for",
  };

  const files = [
    ...sources(join(root, 'apps', 'server', 'src')),
    ...sources(join(root, 'packages')),
    ...sources(join(root, 'scripts')),
  ].map((path) => relative(root, path));

  it('only the files named here use the issue counter of a team', () => {
    const users = files.filter((file) => COUNTER.test(readFileSync(join(root, file), 'utf8')));
    expect(users.filter((file) => !(file in COUNTER_USERS))).toEqual([]);
    expect(Object.keys(COUNTER_USERS).filter((file) => !users.includes(file))).toEqual([]);
  });

  it('only the files named here insert into the issue table', () => {
    const inserters = files.filter((file) =>
      INSERTS_ISSUES.test(readFileSync(join(root, file), 'utf8')),
    );
    expect(inserters.filter((file) => !(file in ISSUE_INSERTERS))).toEqual([]);
    expect(Object.keys(ISSUE_INSERTERS).filter((file) => !inserters.includes(file))).toEqual([]);
  });

  it('the comment of team.moving_from says that whatever gives an issue a number must respect the hold', () => {
    const schema = readFileSync(join(root, 'packages', 'shared', 'src', 'db', 'schema.ts'), 'utf8');
    const at = schema.indexOf("movingFrom: text('moving_from')");
    const comment = schema.slice(schema.lastIndexOf('/**', at), at).replace(/\s*\*\s*/g, ' ');
    expect(comment).toContain(
      'whatever gives an issue a number in this team (creating one today, moving one between teams if that is ever built) must respect the hold',
    );
  });

  it('knows how to fail: a file that uses the counter, or inserts an issue, is found', () => {
    expect(COUNTER.test('set({ issueCounter: sql`${team.issueCounter} + 1` })')).toBe(true);
    expect(COUNTER.test('update team set issue_counter = 4')).toBe(true);
    expect(COUNTER.test('const counted = 1')).toBe(false);
    expect(INSERTS_ISSUES.test('await tx.insert(issue).values(x)')).toBe(true);
    expect(INSERTS_ISSUES.test('insert into issue (workspace_id) values ($1)')).toBe(true);
    expect(INSERTS_ISSUES.test('tx.insert(issueLabel).values(x)')).toBe(false);
  });
});
