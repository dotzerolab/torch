import { importItem, importNote } from '@torch/shared/db/schema';
import { STAGED_KINDS } from '@torch/shared/import-access';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { Db } from '../../db.ts';
import { editIssue, forgetIssue, moveIssue, smallWorld } from '../../test/linear/fixtures.ts';
import { startTestRun, type TestRun } from '../../test/linear/phase-context.ts';
import {
  type FakeLinear,
  type Fault,
  type Faults,
  startFakeLinear,
} from '../../test/linear/server.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { LinearError } from './client.ts';
import { createFetchPhase, FetchStop, fetchPhase } from './fetch.ts';

const databaseUrl = process.env.DATABASE_URL;

const COMPLEX = JSON.stringify({
  errors: [{ message: 'too complex', extensions: { code: 'QUERY_TOO_COMPLEX' } }],
});

/** Makes every query that takes a page start with pages of ten: the client halves its size when asked to. */
const pagesOfTen =
  (then?: (n: number) => Fault | undefined) =>
  (r: { n: number; variables: Record<string, unknown> }): Fault | undefined => {
    if (typeof r.variables.first === 'number' && r.variables.first > 10) {
      return { status: 400, body: COMPLEX };
    }
    return then?.(r.n);
  };

const EXPECTED_ALL = {
  user: 8,
  team: 5,
  membership: 14,
  state: 22,
  label: 12,
  cycle: 7,
  project: 4,
  milestone: 5,
  project_update: 4,
  initiative: 2,
  initiative_update: 2,
  initiative_project: 3,
  document: 7,
  issue: 40,
  relation: 9,
  comment: 60,
  link: 6,
  view: 6,
  template: 6,
};

describe.skipIf(!databaseUrl)('fetchPhase (Postgres)', () => {
  const database = useSharedDatabase();
  const running: FakeLinear[] = [];

  afterEach(async () => {
    await Promise.all(running.splice(0).map((fake) => fake.stop()));
  });

  async function setup(faults: Faults = {}, options: Parameters<typeof startTestRun>[2] = {}) {
    const db: Db = database();
    const fake = await startFakeLinear(smallWorld(), faults);
    running.push(fake);
    const run = await startTestRun(db, fake, options);
    return { db, fake, run };
  }

  const countsOf = async (db: Db, run: TestRun) => {
    const rows = await db.orm
      .select({ kind: importItem.kind, n: sql<number>`count(*)::int` })
      .from(importItem)
      .where(eq(importItem.runId, run.runId))
      .groupBy(importItem.kind);
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
  };

  const rowOf = async (
    db: Db,
    run: TestRun,
    kind: (typeof STAGED_KINDS)[number],
    externalId: string,
  ) => {
    const rows = await db.orm
      .select()
      .from(importItem)
      .where(
        and(
          eq(importItem.runId, run.runId),
          eq(importItem.kind, kind),
          eq(importItem.externalId, externalId),
        ),
      );
    return rows;
  };

  const snapshot = async (db: Db, run: TestRun) => {
    const rows = await db.orm.select().from(importItem).where(eq(importItem.runId, run.runId));
    return rows
      .map((r) =>
        `${r.kind}|${r.externalId}|${r.teamExternalId}|${r.parentExternalId}|${JSON.stringify(r.payload)}`.replace(
          /127\.0\.0\.1:\d+/g,
          '127.0.0.1:PORT',
        ),
      )
      .sort();
  };

  it('stages the small world: exact count per kind', async () => {
    const { db, fake, run } = await setup();
    await fetchPhase(await run.context());
    expect(await countsOf(db, run)).toEqual(EXPECTED_ALL);
    expect(Object.keys(EXPECTED_ALL).sort()).toEqual([...STAGED_KINDS].sort());
    // Rows belong to the workspace of the run, and keep what Linear said, unknown fields too.
    const [row] = await db.orm
      .select()
      .from(importItem)
      .where(and(eq(importItem.runId, run.runId), eq(importItem.externalId, 'iss-eng-1')));
    expect(row?.workspaceId).toBe(run.fixture.workspaceId);
    expect(row?.kind).toBe('issue');
    expect(row?.teamExternalId).toBe('team-eng');
    expect(row?.payload).toMatchObject({ identifier: 'ENG-1', team: { id: 'team-eng' } });
    expect(await run.notes()).toEqual([]);
    expect(fake.requests.length).toBeGreaterThan(30);
    // Done: a later call reads nothing.
    const before = fake.requests.length;
    await fetchPhase(await run.context());
    expect(fake.requests).toHaveLength(before);
    expect(await countsOf(db, run)).toEqual(EXPECTED_ALL);
  });

  it('completes the subscribers of an issue that has more than the first page of them', async () => {
    const { db, run } = await setup();
    await fetchPhase(await run.context());
    const rows = await db.orm
      .select()
      .from(importItem)
      .where(and(eq(importItem.runId, run.runId), eq(importItem.kind, 'issue')));
    const many = rows.find((r) => (r.payload as { title: string }).title === 'Subscribed by many');
    const subscribers = (
      (many?.payload ?? {}) as {
        subscribers: { nodes: { id: string }[]; pageInfo: { hasNextPage: boolean } };
      }
    ).subscribers;
    expect(subscribers.nodes).toHaveLength(23);
    expect(new Set(subscribers.nodes.map((n) => n.id)).size).toBe(23);
    expect(subscribers.pageInfo.hasNextPage).toBe(false);
  });

  it('keeps only what belongs to the chosen teams', async () => {
    const { db, run } = await setup({}, { teamIds: ['team-eng'] });
    await fetchPhase(await run.context());
    const rows = await db.orm.select().from(importItem).where(eq(importItem.runId, run.runId));
    // An initiative is of the whole workspace: it keeps the team that leads it, chosen or not.
    const teams = new Set(
      rows
        .filter((r) => r.kind !== 'initiative')
        .map((r) => r.teamExternalId)
        .filter((t) => t !== null),
    );
    expect([...teams]).toEqual(['team-eng']);
    const ids = (kind: string) => rows.filter((r) => r.kind === kind).map((r) => r.externalId);
    expect(ids('team')).toEqual(['team-eng']);
    expect(ids('issue')).toHaveLength(22);
    // Projects with at least one chosen team: Harbor (operations only) is left out, Bridge (both) is kept.
    expect(ids('project').sort()).toEqual(['prj-atlas', 'prj-bridge', 'prj-lantern']);
    // What refers to an object that is not staged is dropped: relations and links of other teams, their comments.
    const issueIds = new Set(ids('issue'));
    for (const row of rows.filter((r) => r.kind === 'relation' || r.kind === 'link')) {
      expect(issueIds.has(row.parentExternalId ?? ''), `${row.kind} ${row.externalId}`).toBe(true);
    }
    expect(ids('comment')).not.toContain('cmt-ops-1');
    expect(ids('comment')).not.toContain('cmt-lab-1');
    expect(ids('milestone')).not.toContain('ms-harbor-1');
    expect(ids('project_update')).not.toContain('pu-harbor-1');
    expect(ids('document')).not.toContain('doc-ops');
    expect(ids('view')).not.toContain('view-ops');
    // Workspace-level things are kept: people, initiatives, workspace documents.
    expect(ids('user')).toHaveLength(8);
    expect(ids('document')).toContain('doc-workspace');
    expect(ids('initiative')).toHaveLength(2);
  });

  it('killed after request 9, a second call ends with the same rows and does not read the first pages again', async () => {
    const whole = await setup();
    await fetchPhase(await whole.run.context());
    const expected = await snapshot(whole.db, whole.run);
    const totalRequests = whole.fake.requests.length;

    const controller = new AbortController();
    const { db, fake, run } = await setup({
      afterAnswer: (r) => {
        if (r.n === 9) controller.abort();
      },
    });
    await expect(fetchPhase(await run.context({ signal: controller.signal }))).rejects.toThrow();
    const saved = await run.state();
    expect(saved.position.query).toBeGreaterThan(0);
    expect(fake.requests).toHaveLength(9);

    fake.faults.afterAnswer = undefined;
    fake.requests.length = 0;
    await fetchPhase(await run.context());
    expect(await snapshot(db, run)).toEqual(expected);
    // The pages that were saved are not read again.
    expect(fake.requests.length).toBeLessThanOrEqual(totalRequests - 8);
    const firstQuery = JSON.parse(fake.requests[0]?.body ?? '{}').query as string;
    expect(firstQuery).not.toMatch(/^query (Users|Teams)\b/);
  });

  it('killed in the middle of a query, goes on from the saved cursor of that query', async () => {
    const controller = new AbortController();
    const faults: Faults = {};
    faults.intercept = pagesOfTen();
    const { db, fake, run } = await setup(faults, { teamIds: ['team-eng'] });
    faults.afterAnswer = (r) => {
      const document = JSON.parse(r.body).query as string;
      if (document.startsWith('query Issues(') && r.variables.after) controller.abort();
    };
    await expect(fetchPhase(await run.context({ signal: controller.signal }))).rejects.toThrow();
    const saved = await run.state();
    expect(saved.position.cursor).toEqual(expect.any(String));
    const staged = (await countsOf(db, run)).issue ?? 0;
    expect(staged).toBeGreaterThanOrEqual(10);
    expect(staged).toBeLessThan(22);

    faults.afterAnswer = undefined;
    fake.requests.length = 0;
    await fetchPhase(await run.context());
    expect((await countsOf(db, run)).issue).toBe(22);
    const issueRequests = fake.requests.filter((r) =>
      (JSON.parse(r.body).query as string).startsWith('query Issues('),
    );
    expect(issueRequests[0]?.variables.after).toBe(saved.position.cursor);
  });

  it('an object that appears on two pages is stored once, the later version', async () => {
    const world = smallWorld();
    const faults: Faults = { overlap: 1 };
    faults.intercept = pagesOfTen();
    const fake = await startFakeLinear(world, faults);
    running.push(fake);
    const db = database();
    const run = await startTestRun(db, fake, { teamIds: ['team-eng'] });
    const engIssues = [...world.issues]
      .filter((i) => i.teamId === 'team-eng')
      .sort((a, b) => (a.createdAt as string).localeCompare(b.createdAt as string));
    const lastOfFirstPage = engIssues[9];
    let edited = false;
    faults.afterAnswer = (r) => {
      const document = JSON.parse(r.body).query as string;
      if (
        !edited &&
        document.startsWith('query Issues(') &&
        r.variables.first === 10 &&
        !r.variables.after
      ) {
        edited = true;
        editIssue(world, lastOfFirstPage?.id as string, { title: 'Changed between two pages' });
      }
    };
    await fetchPhase(await run.context());
    expect(edited).toBe(true);
    const rows = await rowOf(db, run, 'issue', lastOfFirstPage?.id as string);
    expect(rows).toHaveLength(1);
    expect(((rows[0]?.payload ?? {}) as { title?: string }).title).toBe(
      'Changed between two pages',
    );
    expect((await countsOf(db, run)).issue).toBe(22);
  });

  it('a cursor the server no longer knows restarts that query only', async () => {
    const faults: Faults = {};
    faults.intercept = pagesOfTen();
    const { db, fake, run } = await setup(faults, { teamIds: ['team-eng'] });
    let refused = false;
    faults.afterAnswer = (r) => {
      const document = JSON.parse(r.body).query as string;
      if (!refused && document.startsWith('query Issues(') && !r.variables.after) {
        refused = true;
        faults.expireCursors = 1;
      }
    };
    await fetchPhase(await run.context());
    faults.afterAnswer = undefined;
    // Every query is asked for in pages of ten once the stand-in has refused the larger ones.
    const reads = (name: string) =>
      fake.requests.filter(
        (r) =>
          (JSON.parse(r.body).query as string).startsWith(`query ${name}(`) &&
          r.variables.first === 10,
      ).length;
    expect(reads('Users')).toBe(1);
    expect(reads('Teams')).toBe(1);
    const issueCalls = fake.requests.filter((r) =>
      (JSON.parse(r.body).query as string).startsWith('query Issues('),
    );
    const starts = issueCalls.filter((r) => !r.variables.after && r.variables.first === 10);
    expect(starts.length).toBe(2);
    expect((await countsOf(db, run)).issue).toBe(22);
    expect(await run.notes()).toEqual([]);
  });

  it('gives up on a query whose cursors are never known', async () => {
    const faults: Faults = {};
    faults.intercept = pagesOfTen();
    const { run } = await setup(faults, { teamIds: ['team-eng'] });
    faults.expireCursors = true;
    const error = await fetchPhase(await run.context()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LinearError);
    expect((error as LinearError).code).toBe('invalid_answer');
  });

  it('a service that keeps giving the same cursor ends the run with invalid_answer, and does not read for ever', async () => {
    const faults: Faults = {};
    const stuck = JSON.stringify({
      data: {
        users: { nodes: [{ id: 'u1' }], pageInfo: { hasNextPage: true, endCursor: 'same' } },
      },
    });
    faults.intercept = () => ({ status: 200, body: stuck });
    const { fake, run } = await setup(faults, { teamIds: ['team-eng'] });
    const error = await fetchPhase(await run.context()).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as LinearError).code).toBe('invalid_answer');
    expect(fake.requests).toHaveLength(2);
  });

  it('the same in the follow-up of the subscribers of an issue', async () => {
    const faults: Faults = {};
    const { fake, run } = await setup(faults, { teamIds: ['team-eng'] });
    const stuck = JSON.stringify({
      data: {
        issue: {
          subscribers: {
            nodes: [{ id: 'u1' }],
            pageInfo: { hasNextPage: true, endCursor: 'same' },
          },
        },
      },
    });
    faults.intercept = (r) => {
      const document = JSON.parse(r.body).query as string;
      return document.startsWith('query IssueSubscribers(')
        ? { status: 200, body: stuck }
        : undefined;
    };
    const error = await fetchPhase(await run.context()).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as LinearError).code).toBe('invalid_answer');
    expect(
      fake.requests.filter((r) =>
        (JSON.parse(r.body).query as string).startsWith('query IssueSubscribers('),
      ).length,
    ).toBe(2);
  });

  it('an issue that moved from ENG to OPS between pages is stored once, in OPS', async () => {
    const world = smallWorld();
    const faults: Faults = {};
    faults.intercept = pagesOfTen();
    const fake = await startFakeLinear(world, faults);
    running.push(fake);
    const db = database();
    const run = await startTestRun(db, fake, { teamIds: ['team-eng', 'team-ops'] });
    let moved = false;
    faults.afterAnswer = (r) => {
      const document = JSON.parse(r.body).query as string;
      if (!moved && document.startsWith('query Issues(') && !r.variables.after) {
        moved = true;
        moveIssue(world, 'iss-eng-3', 'team-ops');
      }
    };
    await fetchPhase(await run.context());
    expect(moved).toBe(true);
    const rows = await rowOf(db, run, 'issue', 'iss-eng-3');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.teamExternalId).toBe('team-ops');
    expect(rows[0]?.payload).toMatchObject({ identifier: 'OPS-9', previousIdentifiers: ['ENG-3'] });
    const issues = (await countsOf(db, run)).issue;
    expect(issues).toBe(30);
  });

  it('says so when the issues read are fewer than the team says it has, trash apart', async () => {
    const world = smallWorld();
    const faults: Faults = {};
    const fake = await startFakeLinear(world, faults);
    running.push(fake);
    const db = database();
    const run = await startTestRun(db, fake, {});
    faults.afterAnswer = (r) => {
      const document = JSON.parse(r.body).query as string;
      if (document.startsWith('query Teams(')) {
        faults.afterAnswer = undefined;
        forgetIssue(world, 'iss-eng-5');
      }
    };
    await fetchPhase(await run.context());
    const notes = await run.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      code: 'count_mismatch',
      severity: 'warning',
      kind: 'issue',
      teamExternalId: 'team-eng',
      identifier: 'ENG',
      data: { staged: 20, expected: 21 },
    });
    // Run again: the check was part of the last save, so it is not written twice.
    await fetchPhase(await run.context());
    expect(await run.notes()).toHaveLength(1);
  });

  it('stops with too_many_issues above the cap, and says so', async () => {
    const { run } = await setup();
    const phase = createFetchPhase({ maxIssues: 25 });
    const error = await phase(await run.context()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(FetchStop);
    expect((error as FetchStop).code).toBe('too_many_issues');
    const notes = await run.notes();
    expect(notes.map((n) => [n.code, n.severity])).toEqual([['too_many_issues', 'blocker']]);
    // A second call stops again, the same way, and does not write the line twice.
    await expect(phase(await run.context())).rejects.toThrow(FetchStop);
    expect(await run.notes()).toHaveLength(1);
  });

  it('keeps the progress, and says when it is waiting for the limit to refill', async () => {
    const faults: Faults = {};
    faults.intercept = (r) => (r.n === 1 ? { rateLimited: { retryAfter: 1 } } : undefined);
    const { db, run } = await setup(faults, { teamIds: ['team-eng'] });
    const waits: unknown[] = [];
    const ctx = await run.context();
    const save = ctx.save;
    ctx.save = async (position, progress, tx) => {
      if ('waitingUntil' in progress) waits.push(progress.waitingUntil);
      await save(position, progress, tx);
    };
    await fetchPhase(ctx);
    expect(waits.some((w) => typeof w === 'string')).toBe(true);
    expect(waits.at(-1)).toBeNull();
    const state = await run.state();
    const total = Object.values(await countsOf(db, run)).reduce((a, b) => a + b, 0);
    expect(state.progress.done).toBe(total);
    expect(state.progress.waitingUntil).toBeNull();
  });

  it('writes nothing but staging rows, the position of the run and its notes', async () => {
    const { db, run } = await setup();
    const tables = ['issue', 'comment', 'team', 'member', 'external_ref', 'event', 'audit_log'];
    const countRows = async () =>
      Promise.all(
        tables.map(async (t) => {
          const result = await db.pool.query(
            `select count(*)::int as n from ${t} where workspace_id = $1`,
            [run.fixture.workspaceId],
          );
          return [t, result.rows[0].n];
        }),
      );
    const before = await countRows();
    await fetchPhase(await run.context());
    expect(await countRows()).toEqual(before);
  });

  it('never stores the key', async () => {
    const { db, fake, run } = await setup();
    await fetchPhase(await run.context());
    const dump = JSON.stringify([
      await db.orm.select().from(importItem).where(eq(importItem.runId, run.runId)),
      await db.orm.select().from(importNote).where(eq(importNote.runId, run.runId)),
      await run.state(),
    ]);
    expect(dump).not.toContain(fake.keys.owner);
  });
});
