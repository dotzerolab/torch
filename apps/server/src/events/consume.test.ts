import { event, eventSequence } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { MAX_EVENT_ROWS, readEventRows } from './consume.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[events/consume.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('the system reader of the outbox', () => {
  const getDb = useSharedDatabase();

  async function write(workspaceId: string, count: number, teamId: string | null = null) {
    const { orm } = getDb();
    await orm.insert(event).values(
      Array.from({ length: count }, () => ({
        workspaceId,
        teamId,
        type: 'handoff.sent',
        version: 1,
        client: 'system' as const,
        subjectType: 'handoff',
        subjectId: crypto.randomUUID(),
      })),
    );
  }
  const read = (workspaceId: string, after: number, limit: number) =>
    getDb().orm.transaction((tx) => readEventRows(tx, workspaceId, after, limit));

  it('returns the numbered rows after a number, in order, with the head', async () => {
    const f = await createWorkspaceFixture(getDb().orm);
    await write(f.workspaceId, 5);
    const all = await read(f.workspaceId, 0, 100);
    expect(all.rows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(all.head).toBe(5);
    expect(all.pruned).toBe(0);
    const tail = await read(f.workspaceId, 3, 100);
    expect(tail.rows.map((row) => row.seq)).toEqual([4, 5]);
    const none = await read(f.workspaceId, 5, 100);
    expect(none.rows).toEqual([]);
    expect(none.head).toBe(5);
  });

  it('reads events of no team, which the actor-scoped reader never returns', async () => {
    const f = await createWorkspaceFixture(getDb().orm);
    await write(f.workspaceId, 2, null);
    await write(f.workspaceId, 1, f.teams.eng.id);
    const got = await read(f.workspaceId, 0, 100);
    expect(got.rows.map((row) => row.teamId)).toEqual([null, null, f.teams.eng.id]);
  });

  it('never returns another workspace and caps a page', async () => {
    const a = await createWorkspaceFixture(getDb().orm);
    const b = await createWorkspaceFixture(getDb().orm);
    await write(a.workspaceId, 3);
    await write(b.workspaceId, 2);
    expect((await read(a.workspaceId, 0, 100)).rows).toHaveLength(3);
    expect(
      (await read(b.workspaceId, 0, 100)).rows.every((r) => r.workspaceId === b.workspaceId),
    ).toBe(true);
    expect((await read(a.workspaceId, 0, 2)).rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(MAX_EVENT_ROWS).toBe(500);
  });

  it('starts after the pruned prefix and reports it', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    await write(f.workspaceId, 4);
    await orm.delete(event).where(eq(event.workspaceId, f.workspaceId));
    await orm
      .update(eventSequence)
      .set({ prunedThrough: 4 })
      .where(eq(eventSequence.workspaceId, f.workspaceId));
    await write(f.workspaceId, 2);
    const got = await read(f.workspaceId, 1, 100);
    expect(got.pruned).toBe(4);
    expect(got.rows.map((row) => row.seq)).toEqual([5, 6]);
  });

  it('a workspace with no events has head 0 and no rows', async () => {
    const f = await createWorkspaceFixture(getDb().orm);
    expect(await read(f.workspaceId, 0, 10)).toEqual({ rows: [], head: 0, pruned: 0 });
  });
});
