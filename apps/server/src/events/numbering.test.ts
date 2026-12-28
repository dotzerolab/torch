// The outbox numbering under concurrent writers (the race a pull reader must survive). Events are numbered per workspace
// as their transaction commits, by the deferred constraint trigger `event_assign_seq`, so a reader that has seen number N
// has seen every committed event below N. These tests run real transactions against each other: fifty writers with
// random delays and a poller, a control run proving the poller on `occurred_at` order does lose rows, the three paths
// that would deadlock with a lock taken by application code, and a structural check that nothing in the server can
// make the trigger fire early.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createComment } from '../comments/service.ts';
import { createDb, createPool, type Db } from '../db.ts';
import { completeAttachment, initAttachment } from '../files/attachments.ts';
import { createFakeStorage } from '../files/fake-storage.ts';
import { finalKeyOf } from '../files/keys.ts';
import { createIssue } from '../issues/create-issue.ts';
import { updateIssue } from '../issues/update-issue.ts';
import {
  createWorkspaceFixture,
  patient,
  pgErrorCode,
  withTempDatabase,
} from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, newLabel } from '../test/issue-helpers.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { archiveWorkflowState } from '../workflow/service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[events/numbering.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const randomMs = (max: number) => Math.floor(Math.random() * (max + 1));

type Queryable = Pick<pg.Pool, 'query'>;
type Workspace = {
  workspaceId: string;
  teams: { eng: { id: string } };
  members: { owner: { id: string } };
};

/** Plain event rows as the recorders insert them: no number, `occurred_at` taken at the statement (`clock_timestamp()`). */
async function insertEvents(q: Queryable, f: Workspace, count = 1): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `insert into event (workspace_id, team_id, type, version, occurred_at, actor_id, client, subject_type, subject_id, data)
     select $1::uuid, $2::uuid, 'issue.created', 1, clock_timestamp(), $3::uuid, 'web', 'issue', gen_random_uuid(), '{}'::jsonb
       from generate_series(1, $4::int)
     returning id`,
    [f.workspaceId, f.teams.eng.id, f.members.owner.id, count],
  );
  return rows.map((row) => row.id);
}

type Numbered = { id: string; seq: string | null; type: string; subject_id: string };

const eventsBySeq = async (q: Queryable, workspaceId: string): Promise<Numbered[]> =>
  (
    await q.query<Numbered>(
      'select id, seq, type, subject_id from event where workspace_id = $1 order by seq nulls first, ord',
      [workspaceId],
    )
  ).rows;

/** Every committed event of the workspace has a number, and the numbers are exactly 1..n: none missing, none twice. */
async function expectGapFree(q: Queryable, workspaceId: string): Promise<Numbered[]> {
  const rows = await eventsBySeq(q, workspaceId);
  expect(rows.filter((row) => row.seq === null)).toEqual([]);
  expect(rows.map((row) => Number(row.seq))).toEqual(rows.map((_, index) => index + 1));
  return rows;
}

/** A throwaway database; once the test is done, no committed event row anywhere in it is left without a number. */
const inDatabase = <T>(fn: (db: Db, url: string) => Promise<T>): Promise<T> =>
  withTempDatabase(async (db, url) => {
    const value = await fn(db, url);
    const { rows } = await db.pool.query<{ unnumbered: string }>(
      'select count(*) as unnumbered from event where seq is null',
    );
    expect(rows[0]?.unnumbered).toBe('0');
    return value;
  });

/** "ok", the refusal code, or `threw <pg code>` for a call that rejected (a deadlock victim is `threw 40P01`). */
function outcome(settled: PromiseSettledResult<unknown>): string {
  if (settled.status === 'rejected') {
    return `threw ${pgErrorCode(settled.reason) ?? String(settled.reason)}`;
  }
  const value = settled.value as { ok: boolean; code?: string; error?: { code: string } };
  return value.ok ? 'ok' : (value.code ?? value.error?.code ?? 'refused');
}

/** Resolves once some backend of this database waits for a lock held by another transaction. */
async function waitUntilBlocked(db: Db): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rowCount } = await db.pool.query(
      `select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (rowCount) return;
    await sleep(10);
  }
  throw new Error('no statement ever started waiting for a lock');
}

/**
 * Runs `run` on a connection of its own (the PATCH of the scenario) and freezes it right before the statement that
 * `holdBefore` names, with every lock it took so far still held. `release()` lets it go on.
 */
async function frozenWriter<T>(
  url: string,
  holdBefore: (text: string) => boolean,
  run: (writerDb: Db) => Promise<T>,
) {
  const writerDb = patient(createDb(url));
  let reached = () => {};
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = spyOnPool(writerDb.pool, {
    before: async (text) => {
      if (!holdBefore(text)) return;
      reached();
      await released;
    },
  });
  const result = run(writerDb);
  result.catch(() => undefined);
  await Promise.race([
    arrived,
    result.then(() => {
      throw new Error('the writer finished without reaching the statement to freeze before');
    }),
  ]);
  return {
    result,
    release,
    async close() {
      release();
      spy.stop();
      await result.catch(() => undefined);
      await writerDb.close();
    },
  };
}

const isCommit = (text: string) => text.trim().toLowerCase() === 'commit';
const isEventInsert = (text: string) => /^insert into "event"/i.test(text.trim());

describe.skipIf(!databaseUrl)('events are numbered in commit order', () => {
  it('two transactions numbered in turn get consecutive numbers in commit order', async () => {
    await inDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const a = await db.pool.connect();
      const b = await db.pool.connect();
      try {
        await a.query('begin');
        const [aRow] = await insertEvents(a, f);
        await b.query('begin');
        const [bRow] = await insertEvents(b, f);
        await a.query('commit');
        // A's row is visible with its number; B's is not visible at all yet.
        const afterA = await eventsBySeq(db.pool, f.workspaceId);
        expect(afterA.map((row) => [row.id, row.seq])).toEqual([[aRow, '1']]);
        await b.query('commit');
        const afterB = await eventsBySeq(db.pool, f.workspaceId);
        expect(afterB.map((row) => [row.id, row.seq])).toEqual([
          [aRow, '1'],
          [bRow, '2'],
        ]);

        // The other way round: the one that started first but commits last gets the later number.
        await a.query('begin');
        const [lateRow] = await insertEvents(a, f);
        await b.query('begin');
        const [earlyRow] = await insertEvents(b, f);
        await b.query('commit');
        await a.query('commit');
        const last = (await eventsBySeq(db.pool, f.workspaceId)).slice(-2);
        expect(last.map((row) => [row.id, row.seq])).toEqual([
          [earlyRow, '3'],
          [lateRow, '4'],
        ]);
      } finally {
        a.release();
        b.release();
      }
    });
  });

  it('two transactions writing the same two workspaces in opposite order commit together without a deadlock', async () => {
    await inDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);
      // Both sequence rows exist, so the commits below only ever update them.
      await insertEvents(db.pool, a);
      await insertEvents(db.pool, b);
      // The window the cycle needs: every update of a sequence row sleeps while it holds the row.
      await db.pool.query(
        `create function slow_sequence() returns trigger language plpgsql as
         $$ begin perform pg_sleep(0.2); return new; end $$`,
      );
      await db.pool.query(
        `create trigger slow_sequence before update on event_sequence
         for each row execute function slow_sequence()`,
      );
      const x = await db.pool.connect();
      const y = await db.pool.connect();
      try {
        await x.query('begin');
        await y.query('begin');
        // X writes A then B, Y writes B then A: fired in insert order, the two commits would lock the rows crosswise.
        const xInA = await insertEvents(x, a, 2);
        const xInB = await insertEvents(x, b, 1);
        const yInB = await insertEvents(y, b, 2);
        const yInA = await insertEvents(y, a, 1);
        const settled = await Promise.allSettled([x.query('commit'), y.query('commit')]);
        expect(
          settled.map((result) =>
            result.status === 'fulfilled' ? 'ok' : `threw ${pgErrorCode(result.reason)}`,
          ),
        ).toEqual(['ok', 'ok']);

        const inOrder = async (workspace: Workspace) => {
          const rows = await expectGapFree(db.pool, workspace.workspaceId);
          expect(rows).toHaveLength(4);
          return (ids: string[]) => ids.map((id) => Number(rows.find((row) => row.id === id)?.seq));
        };
        const seqsInA = await inOrder(a);
        const seqsInB = await inOrder(b);
        // One transaction's rows in one workspace are numbered together.
        const [x1, x2] = seqsInA(xInA);
        expect(x2).toBe((x1 ?? 0) + 1);
        const [y1, y2] = seqsInB(yInB);
        expect(y2).toBe((y1 ?? 0) + 1);
        expect(seqsInA(yInA)).toHaveLength(1);
        expect(seqsInB(xInB)).toHaveLength(1);
      } finally {
        x.release();
        y.release();
      }
    });
  });

  it('a transaction that inserts events and then waits on a row another one holds, while that one also inserted events, does not deadlock', async () => {
    await inDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = await freshTeam(db, f, 'ABA');
      const shared = await makeIssue(db, f, t.team.id, 'The row both want');
      const baseline = (await eventsBySeq(db.pool, f.workspaceId)).length;
      const a = await db.pool.connect();
      const b = await db.pool.connect();
      try {
        // A writes events first, then B takes the issue and writes events, then A wants the issue B holds.
        await a.query('begin');
        const aRows = await insertEvents(a, f, 2);
        await b.query('begin');
        await b.query(`update issue set title = 'B' where id = $1`, [shared.id]);
        const bRows = await insertEvents(b, f, 2);
        const aWaits = a.query(`update issue set title = 'A' where id = $1`, [shared.id]);
        aWaits.catch(() => undefined);
        await waitUntilBlocked(db);

        // With a sequence lock taken by the insert, B's insert above would wait for A's lock while A waits for B's
        // issue: Postgres would abort one of them with 40P01. Here neither holds anything the other needs.
        await b.query('commit');
        await aWaits;
        await a.query('commit');

        const rows = await expectGapFree(db.pool, f.workspaceId);
        const seqOf = (id: string) => Number(rows.find((row) => row.id === id)?.seq);
        expect(bRows.map(seqOf)).toEqual([baseline + 1, baseline + 2]);
        expect(aRows.map(seqOf)).toEqual([baseline + 3, baseline + 4]);
      } finally {
        a.release();
        b.release();
      }
    });
  });

  it('archiving a state with moveIssuesTo while a PATCH holds one of its issues (workflow/service.ts:279-291)', async () => {
    await inDatabase(async (db, url) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = await freshTeam(db, f, 'ARC');
      const owner = await actorOf(db, f, 'owner');
      const started = t.stateId('started');
      const issues = [];
      for (const title of ['one', 'two', 'three']) {
        issues.push(await makeIssue(db, f, t.team.id, title, { stateId: started }));
      }
      // The archive locks the issues in id order: the PATCH holds the last one, so the archive has the others by then.
      const held =
        issues
          .map((row) => row.id)
          .sort()
          .at(-1) ?? '';
      const patch = await frozenWriter(url, isCommit, (writerDb) =>
        updateIssue(writerDb.orm, owner, held, { title: 'patched' }),
      );
      try {
        const archive = archiveWorkflowState(db.orm, owner, t.team.id, started, {
          moveIssuesTo: t.stateId('unstarted'),
        });
        archive.catch(() => undefined);
        await waitUntilBlocked(db);
        patch.release();
        const outcomes = (await Promise.allSettled([patch.result, archive])).map(outcome);
        expect(outcomes).toEqual(['ok', 'ok']);
      } finally {
        await patch.close();
      }
      const rows = await expectGapFree(db.pool, f.workspaceId);
      // Three creations, then the PATCH (it committed first), then the six events of the archive, one transaction.
      expect(rows[3]).toMatchObject({ type: 'issue.updated', subject_id: held });
      expect(
        rows
          .slice(4)
          .map((row) => row.type)
          .sort(),
      ).toEqual([
        'issue.state_changed',
        'issue.state_changed',
        'issue.state_changed',
        'issue.updated',
        'issue.updated',
        'issue.updated',
      ]);
    });
  });

  it('a rejected attachment completion (touchIssue, files/attachments.ts:336-347) while a PATCH holds that issue', async () => {
    await inDatabase(async (db, url) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = await freshTeam(db, f, 'ATT');
      const owner = await actorOf(db, f, 'owner');
      const target = await makeIssue(db, f, t.team.id, 'Attach here');
      const storage = createFakeStorage();
      const png = new Uint8Array(64);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const started = await initAttachment(db.orm, storage, owner, target.id, {
        fileName: 'shot.png',
        contentType: 'image/png',
        size: 64,
      });
      if (!started.ok) throw new Error(`setup: init refused ${started.code}`);
      const staging = started.value.upload.fields?.key ?? '';
      storage.put(staging, png, 'image/png');
      const attachmentId = started.value.attachment.id;

      let patch: Awaited<ReturnType<typeof frozenWriter>> | undefined;
      // The first complete runs to its end while the second one copies, then the staged bytes change: the second one
      // finds a published row and a copy that fails the check, so it records a removal and touches the issue.
      let raced = false;
      const racing = {
        ...storage,
        copy: async (from: string, to: string) => {
          if (!raced) {
            raced = true;
            const first = await completeAttachment(db.orm, storage, owner, attachmentId);
            if (!first.ok) throw new Error(`setup: first complete refused ${first.code}`);
            storage.put(
              from,
              new TextEncoder().encode('<html>swapped</html>'.padEnd(64, ' ')),
              'image/png',
            );
            // A PATCH takes the issue now and is frozen before its commit.
            patch = await frozenWriter(url, isCommit, (writerDb) =>
              updateIssue(writerDb.orm, owner, target.id, { title: 'patched' }),
            );
          }
          return storage.copy(from, to);
        },
      };
      try {
        const rejected = completeAttachment(db.orm, racing, owner, attachmentId);
        rejected.catch(() => undefined);
        // Wait for the PATCH to exist, then for the completion to queue behind it.
        const deadline = Date.now() + 5000;
        while (!patch && Date.now() < deadline) await sleep(10);
        if (!patch) throw new Error('the PATCH was never started');
        await waitUntilBlocked(db);
        patch.release();
        const outcomes = (await Promise.allSettled([patch.result, rejected])).map(outcome);
        // The completion is refused as rejected, but its transaction commits (the removal is recorded and kept).
        expect(outcomes).toEqual(['ok', 'file_rejected']);
      } finally {
        await patch?.close();
      }
      const rows = await expectGapFree(db.pool, f.workspaceId);
      // Creation, the first complete, the PATCH (committed first), then the removal of the second complete.
      expect(rows).toHaveLength(4);
      const { rows: patched } = await db.pool.query<{ seq: string }>(
        `select seq from event where workspace_id = $1 and data->'changes' ? 'title'`,
        [f.workspaceId],
      );
      expect(patched.map((row) => row.seq)).toEqual(['3']);
      const removals = await db.pool.query(
        `select 1 from issue_activity where issue_id = $1 and type = 'issue.attachment_removed'`,
        [target.id],
      );
      expect(removals.rowCount).toBe(1);
      expect(storage.keys()).not.toContain(finalKeyOf(f.workspaceId, attachmentId));
    });
  });

  it('an update with labels (two recorder calls) while a comment is written on the same issue (update-issue.ts:218-220)', async () => {
    await inDatabase(async (db, url) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = await freshTeam(db, f, 'LBL');
      const owner = await actorOf(db, f, 'owner');
      const target = await makeIssue(db, f, t.team.id, 'Labelled');
      const bug = await newLabel(db, f, 'bug');
      const before = (await eventsBySeq(db.pool, f.workspaceId)).length;
      // Frozen between its two recorder calls: the first event is written, the second is not.
      let eventInserts = 0;
      const patch = await frozenWriter(
        url,
        (text) => isEventInsert(text) && ++eventInserts === 2,
        (writerDb) =>
          updateIssue(writerDb.orm, owner, target.id, {
            title: 'Labelled and renamed',
            addLabelIds: [bug.id],
          }),
      );
      try {
        const written = createComment(db.orm, owner, target.id, { body: 'A comment' });
        written.catch(() => undefined);
        await waitUntilBlocked(db);
        patch.release();
        const outcomes = (await Promise.allSettled([patch.result, written])).map(outcome);
        expect(outcomes).toEqual(['ok', 'ok']);
      } finally {
        await patch.close();
      }
      const rows = (await expectGapFree(db.pool, f.workspaceId)).slice(before);
      // One transaction, two recorder calls: the two events of the update are consecutive, the comment follows.
      expect(rows.map((row) => row.type)).toEqual([
        'issue.updated',
        'issue.updated',
        'comment.created',
      ]);
    });
  });

  it('an issue create and an issue update on the same team run together', async () => {
    await inDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const t = await freshTeam(db, f, 'CRU');
      const owner = await actorOf(db, f, 'owner');
      const existing = [];
      for (let i = 0; i < 4; i++) existing.push(await makeIssue(db, f, t.team.id, `Existing ${i}`));
      for (let round = 0; round < 3; round++) {
        const calls = [
          ...existing.map((row, i) =>
            updateIssue(db.orm, owner, row.id, { title: `r${round} u${i}` }),
          ),
          ...[0, 1, 2, 3].map((i) =>
            createIssue(db.orm, owner, { teamId: t.team.id, title: `r${round} c${i}` }),
          ),
        ];
        const settled = await Promise.allSettled(calls);
        expect(settled.map(outcome)).toEqual(settled.map(() => 'ok'));
      }
      await expectGapFree(db.pool, f.workspaceId);
    });
  });
});

type Race = {
  committed: string[];
  seqCollected: number[];
  seqFinal: number[];
  occurredMissed: number;
  commitsPerSecond: number;
};

/** Fifty writers with random delays (every fifth rolls back), one poller on `seq`, one control poller on `occurred_at`. */
async function runRace(url: string, f: Workspace): Promise<Race> {
  const writers = patient(createPool({ connectionString: url, max: 25 }));
  const readers = patient(createPool({ connectionString: url, max: 3 }));
  try {
    let done = false;
    const committed: string[] = [];
    const startedAt = Date.now();

    const writer = async (index: number) => {
      const client = await writers.pool.connect();
      try {
        await client.query('begin');
        await sleep(randomMs(40));
        const ids = await insertEvents(client, f, 1 + (index % 3));
        await sleep(randomMs(40));
        if (index % 5 === 4) {
          await client.query('rollback');
          return;
        }
        await client.query('commit');
        committed.push(...ids);
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };

    const pollBySeq = async () => {
      const seen: number[] = [];
      let cursor = 0;
      for (;;) {
        const finished = done;
        const { rows } = await readers.pool.query<{ seq: string }>(
          'select seq from event where workspace_id = $1 and seq > $2 order by seq',
          [f.workspaceId, cursor],
        );
        for (const row of rows) {
          cursor = Number(row.seq);
          seen.push(cursor);
        }
        if (finished && rows.length === 0) return seen;
        await sleep(1);
      }
    };

    const pollByTime = async () => {
      const seen: string[] = [];
      let at = '-infinity';
      let after = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const finished = done;
        const { rows } = await readers.pool.query<{ id: string; at: string }>(
          `select id, occurred_at::text as at from event
            where workspace_id = $1 and (occurred_at, id) > ($2::timestamptz, $3::uuid)
            order by occurred_at, id`,
          [f.workspaceId, at, after],
        );
        for (const row of rows) {
          at = row.at;
          after = row.id;
          seen.push(row.id);
        }
        if (finished && rows.length === 0) return seen;
        await sleep(1);
      }
    };

    const pollers = Promise.all([pollBySeq(), pollByTime()]);
    const settled = await Promise.allSettled(
      Array.from({ length: 50 }, (_, index) => writer(index)),
    );
    const elapsed = (Date.now() - startedAt) / 1000;
    done = true;
    const [seqCollected, timeCollected] = await pollers;
    const failed = settled.filter((s) => s.status === 'rejected');
    if (failed.length > 0)
      throw new Error(`a writer failed: ${String((failed[0] as PromiseRejectedResult).reason)}`);

    const final = await eventsBySeq(readers.pool, f.workspaceId);
    const collectedByTime = new Set(timeCollected);
    return {
      committed,
      seqCollected,
      seqFinal: final.map((row) => Number(row.seq)),
      occurredMissed: committed.filter((id) => !collectedByTime.has(id)).length,
      commitsPerSecond: 40 / elapsed,
    };
  } finally {
    await writers.close();
    await readers.close();
  }
}

describe.skipIf(!databaseUrl)('a poller on the event numbers (fifty concurrent writers)', () => {
  const REPEATS = 5;
  // Both tests read the same five runs: the writers are the expensive part.
  let runs: Promise<Race[]> | undefined;
  const races = (): Promise<Race[]> => {
    runs ??= inDatabase(async (db, url) => {
      const results: Race[] = [];
      for (let i = 0; i < REPEATS; i++) {
        const f = await createWorkspaceFixture(db.orm);
        results.push(await runRace(url, f));
      }
      return results;
    });
    return runs;
  };

  it('a poller never sees a gap or a duplicate', async () => {
    const results = await races();
    for (const run of results) {
      expect(run.committed.length).toBeGreaterThan(0);
      // Strictly increasing, once each, and equal to what was committed: numbers 1..n, nothing skipped.
      expect(run.seqCollected).toEqual(run.seqFinal);
      expect(run.seqFinal).toEqual(run.seqFinal.map((_, index) => index + 1));
      expect(run.seqFinal).toHaveLength(run.committed.length);
    }
    const best = Math.max(...results.map((run) => run.commitsPerSecond));
    console.info(
      `[events/numbering] one workspace, 50 writers: ${results
        .map((run) => run.commitsPerSecond.toFixed(0))
        .join(', ')} commits per second per run (best ${best.toFixed(0)}, delays included)`,
    );
  }, 60_000);

  it('the same poller on occurred_at order does see a hole (control)', async () => {
    const results = await races();
    // The detector must be able to lose rows, or the test above proves nothing.
    expect(results.some((run) => run.occurredMissed > 0)).toBe(true);
  }, 60_000);
});

/** Where `text` asks for a repeatable read or serializable transaction without saying `read only` close by. */
function isolationOffences(text: string): number[] {
  const lines: number[] = [];
  for (const match of text.matchAll(/repeatable[\s_-]*read|serializable/gi)) {
    const at = match.index ?? 0;
    const near = text.slice(Math.max(0, at - 200), at + match[0].length + 200);
    if (!/read[\s_-]*only/i.test(near)) lines.push(text.slice(0, at).split('\n').length);
  }
  return lines;
}

describe('no server code can make the numbering trigger fire early or fail at commit', () => {
  const serverRoot = fileURLToPath(new URL('..', import.meta.url));
  const sharedRoot = fileURLToPath(new URL('../../../../packages/shared/src', import.meta.url));
  const migrations = fileURLToPath(new URL('../../migrations', import.meta.url));

  const filesUnder = (dir: string, accept: (name: string) => boolean): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? filesUnder(path, accept) : accept(name) ? [path] : [];
    });
  const source = (name: string) => name.endsWith('.ts') && !name.endsWith('.test.ts');
  const sourceFiles = () => [...filesUnder(serverRoot, source), ...filesUnder(sharedRoot, source)];

  it('no server code sets constraints', () => {
    const files = [...sourceFiles(), ...filesUnder(migrations, (name) => name.endsWith('.sql'))];
    expect(files.length).toBeGreaterThan(50);
    const offenders = files
      .filter((file) => /\bset\s+constraints\b/i.test(readFileSync(file, 'utf8')))
      .map((file) => relative(serverRoot, file));
    expect(offenders).toEqual([]);
  });

  // A writer that runs at repeatable read or serializable and commits after another transaction numbered the same
  // workspace fails at commit with 40001 (the trigger updates a row that changed after its snapshot). Only a read only
  // transaction, like the one of `readEvents`, may use these levels; nothing may make them the connection default.
  it('every repeatable read or serializable transaction in the server is read only', () => {
    const offenders = sourceFiles().flatMap((file) =>
      isolationOffences(readFileSync(file, 'utf8')).map(
        (line) => `${relative(serverRoot, file)}:${line}`,
      ),
    );
    expect(offenders).toEqual([]);
    const defaults = sourceFiles().filter((file) =>
      /default_transaction_isolation/i.test(readFileSync(file, 'utf8')),
    );
    expect(defaults.map((file) => relative(serverRoot, file))).toEqual([]);
  });

  it('the isolation scan flags a writer and accepts a read only reader', () => {
    expect(
      isolationOffences(`orm.transaction(run, { isolationLevel: 'serializable' });`),
    ).toHaveLength(1);
    expect(
      isolationOffences(`orm.transaction(run, { isolationLevel: 'repeatable read' });`),
    ).toHaveLength(1);
    expect(
      isolationOffences(
        `orm.transaction(run, { isolationLevel: 'repeatable read', accessMode: 'read only' });`,
      ),
    ).toEqual([]);
    expect(isolationOffences(`begin isolation level serializable read only`)).toEqual([]);
  });
});
