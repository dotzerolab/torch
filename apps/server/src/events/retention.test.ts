// Retention of the outbox: events older than 90 days are removed as a prefix by number, in bounded batches, and the
// highest removed number is recorded in `event_sequence.pruned_through`, so a reader whose cursor points into the
// removed range is told (410) instead of being handed a feed with a hole.
import { describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '../db.ts';
import {
  createWorkspaceFixture,
  patient,
  pgErrorCode,
  withTempDatabase,
} from '../test/fixtures.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { encodeEventCursor, readEvents } from './read.ts';
import { EVENT_PRUNE_BATCH, EVENT_RETENTION_DAYS, pruneEvents } from './retention.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[events/retention.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

type Workspace = Awaited<ReturnType<typeof createWorkspaceFixture>>;
type Query = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> };

/** One committed event per entry, in this order, each with the given age. */
async function putEvents(q: Query, f: Workspace, ages: number[]) {
  for (const age of ages) {
    await q.query(
      `insert into event (workspace_id, team_id, type, version, occurred_at, client, subject_type, subject_id)
       values ($1, $2, 'issue.created', 1, $3, 'system', 'issue', gen_random_uuid())`,
      [f.workspaceId, f.teams.eng.id, ago(age)],
    );
  }
}

const seqsOf = async (q: Query, f: Workspace): Promise<number[]> =>
  (
    (await q.query('select seq from event where workspace_id = $1 order by seq', [
      f.workspaceId,
    ])) as { rows: { seq: string }[] }
  ).rows.map((row) => Number(row.seq));

const sequenceOf = async (q: Query, f: Workspace) =>
  (
    (await q.query('select last_seq, pruned_through from event_sequence where workspace_id = $1', [
      f.workspaceId,
    ])) as { rows: { last_seq: string; pruned_through: string }[] }
  ).rows.map((row) => ({ last: Number(row.last_seq), pruned: Number(row.pruned_through) }))[0];

describe.skipIf(!databaseUrl)('pruneEvents (Postgres)', () => {
  // Every test has a database of its own: a prune is global, so another test's events would change its counts.
  const inDb = (name: string, run: (db: Db) => Promise<void>) =>
    it(name, () => withTempDatabase((db) => run(db)));

  it('keeps 90 days', () => {
    expect(EVENT_RETENTION_DAYS).toBe(90);
    expect(EVENT_PRUNE_BATCH).toBeGreaterThan(0);
  });

  inDb('prunes the old prefix and records pruned_through', async (db) => {
    const f = await createWorkspaceFixture(db.orm);
    await putEvents(db.pool, f, [120 * DAY, 100 * DAY, 91 * DAY, 89 * DAY, DAY]);

    const removed = await pruneEvents(db.orm, NOW);

    expect(removed).toBe(3);
    expect(await seqsOf(db.pool, f)).toEqual([4, 5]);
    expect(await sequenceOf(db.pool, f)).toEqual({ last: 5, pruned: 3 });
  });

  inDb('only the workspace that has old events is touched', async (db) => {
    const old = await createWorkspaceFixture(db.orm);
    const fresh = await createWorkspaceFixture(db.orm);
    await putEvents(db.pool, old, [100 * DAY, 100 * DAY]);
    await putEvents(db.pool, fresh, [DAY, DAY]);

    await pruneEvents(db.orm, NOW);

    expect(await sequenceOf(db.pool, old)).toEqual({ last: 2, pruned: 2 });
    expect(await sequenceOf(db.pool, fresh)).toEqual({ last: 2, pruned: 0 });
    expect(await seqsOf(db.pool, fresh)).toEqual([1, 2]);
  });

  inDb(
    'a newer event before an older one (clock skew) stops the prune at the first kept row',
    async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      await putEvents(db.pool, f, [100 * DAY, 10 * DAY, 100 * DAY]);

      const removed = await pruneEvents(db.orm, NOW);

      // Number 3 is old too, but it stays behind number 2: pruned_through always means "everything at or below is gone".
      expect(removed).toBe(1);
      expect(await seqsOf(db.pool, f)).toEqual([2, 3]);
      expect(await sequenceOf(db.pool, f)).toEqual({ last: 3, pruned: 1 });
    },
  );

  inDb('running it twice at the same now deletes nothing the second time', async (db) => {
    const f = await createWorkspaceFixture(db.orm);
    await putEvents(db.pool, f, [100 * DAY, 100 * DAY, DAY]);

    expect(await pruneEvents(db.orm, NOW)).toBe(2);
    expect(await pruneEvents(db.orm, NOW)).toBe(0);
    expect(await sequenceOf(db.pool, f)).toEqual({ last: 3, pruned: 2 });
  });

  inDb('the cutoff moves with now and with days', async (db) => {
    const f = await createWorkspaceFixture(db.orm);
    await putEvents(db.pool, f, [40 * DAY, 20 * DAY, DAY]);

    expect(await pruneEvents(db.orm, NOW)).toBe(0);
    expect(await pruneEvents(db.orm, NOW, 30)).toBe(1);
    expect(await pruneEvents(db.orm, new Date(NOW.getTime() + 25 * DAY))).toBe(0);
    expect(await pruneEvents(db.orm, new Date(NOW.getTime() + 75 * DAY))).toBe(1);
    expect(await seqsOf(db.pool, f)).toEqual([3]);
  });

  inDb('removes a long backlog in bounded batches, one transaction each', async (db) => {
    const f = await createWorkspaceFixture(db.orm);
    await putEvents(db.pool, f, [100 * DAY, 100 * DAY, 100 * DAY, 100 * DAY, 100 * DAY, DAY]);
    const spy = spyOnPool(db.pool);
    try {
      const removed = await pruneEvents(db.orm, NOW, EVENT_RETENTION_DAYS, 2);
      expect(removed).toBe(5);
    } finally {
      spy.stop();
    }

    const text = spy.statements.map((statement) => statement.text.trim().toLowerCase());
    // Two full batches and a last one of one row: three deletes, each in its own transaction, none empty.
    expect(text.filter((statement) => statement.startsWith('delete from "event"'))).toHaveLength(3);
    expect(text.filter((statement) => statement === 'commit')).toHaveLength(3);
    expect(await seqsOf(db.pool, f)).toEqual([6]);
    expect(await sequenceOf(db.pool, f)).toEqual({ last: 6, pruned: 5 });
  });

  inDb(
    'a backlog that ends exactly on a batch boundary does not run an empty batch',
    async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      await putEvents(db.pool, f, [100 * DAY, 100 * DAY, 100 * DAY, 100 * DAY, DAY]);
      const spy = spyOnPool(db.pool);
      try {
        expect(await pruneEvents(db.orm, NOW, EVENT_RETENTION_DAYS, 2)).toBe(4);
      } finally {
        spy.stop();
      }
      const deletes = spy.statements.filter((statement) =>
        statement.text.trim().toLowerCase().startsWith('delete from "event"'),
      );
      expect(deletes).toHaveLength(2);
    },
  );

  inDb(
    'readEvents with a cursor below pruned_through is 410, at or above it is fine',
    async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      await putEvents(db.pool, f, [100 * DAY, 100 * DAY, 100 * DAY, DAY, DAY]);
      await pruneEvents(db.orm, NOW);
      const reader = await actorOf(db, f, 'owner');

      const below = await readEvents(db.orm, reader, { after: encodeEventCursor(2) });
      expect(below).toMatchObject({ ok: false, status: 410, code: 'cursor_expired' });
      // Nothing is claimed by an empty answer: a reader that never had a cursor starts at the oldest event kept.
      const fromStart = await readEvents(db.orm, reader, {});
      expect(fromStart.ok && fromStart.value.events.map((event) => event.cursor)).toEqual([
        encodeEventCursor(4),
        encodeEventCursor(5),
      ]);
      // The cursor of the last removed event is still good: everything above it is there.
      const atEdge = await readEvents(db.orm, reader, { after: encodeEventCursor(3) });
      expect(atEdge.ok && atEdge.value.events).toHaveLength(2);
      const above = await readEvents(db.orm, reader, { after: encodeEventCursor(4) });
      expect(above.ok && above.value.events).toHaveLength(1);
    },
  );

  it('a prune and a burst of writers run together without 40P01', async () => {
    await withTempDatabase(async (db, url) => {
      const f = await createWorkspaceFixture(db.orm);
      // A backlog of old events for the prune and a stream of new ones from concurrent transactions.
      await db.pool.query(
        `insert into event (workspace_id, team_id, type, version, occurred_at, client, subject_type, subject_id)
         select $1::uuid, $2::uuid, 'issue.created', 1, $3::timestamptz, 'system', 'issue', gen_random_uuid()
           from generate_series(1, 300)`,
        [f.workspaceId, f.teams.eng.id, ago(100 * DAY)],
      );
      const writers = patient(createPool({ connectionString: url, max: 10 }));
      const pruner = patient(createDb(url));
      try {
        const write = async () => {
          const client = await writers.pool.connect();
          try {
            await client.query('begin');
            await putEvents(client, f, [0, 0]);
            await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 20)));
            await client.query('commit');
          } catch (error) {
            await client.query('rollback').catch(() => undefined);
            throw error;
          } finally {
            client.release();
          }
        };
        const burst = Array.from({ length: 40 }, write);
        const pruning = pruneEvents(pruner.orm, new Date(), EVENT_RETENTION_DAYS, 25);
        const settled = await Promise.allSettled([...burst, pruning]);
        expect(
          settled.map((result) =>
            result.status === 'fulfilled' ? 'ok' : `threw ${pgErrorCode(result.reason)}`,
          ),
        ).toEqual(settled.map(() => 'ok'));
        const removed = settled.at(-1);
        expect(removed?.status === 'fulfilled' && removed.value).toBe(300);
      } finally {
        await writers.close();
        await pruner.close();
      }
      // What is left is the stream of writers, numbered after the backlog, with no gap behind pruned_through.
      const left = await seqsOf(db.pool, f);
      expect(left).toHaveLength(80);
      expect(left).toEqual(left.map((_, index) => 301 + index));
      expect(await sequenceOf(db.pool, f)).toEqual({ last: 380, pruned: 300 });
    });
  });
});
