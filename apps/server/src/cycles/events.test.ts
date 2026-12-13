// The outbox events of a cycle: `cycle.started` and `cycle.completed`, written in the transaction that changed the cycle.
import { cycle, event, notification } from '@torch/shared/db/schema';
import { and, eq, like } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { consumeWorkspace } from '../notifications/consume.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness } from '../test/v1-harness.ts';
import { V1_EVENT_TYPES } from '../v1/feed.ts';
import { recordCycleEvent } from './events.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[cycles/events.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const DAY = 86_400_000;

describe.skipIf(!databaseUrl)('cycle events', () => {
  const getDb = useSharedDatabase();
  const harness = createV1Harness(getDb);
  let counter = 0;

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const startsAt = new Date(Date.UTC(2027, 3, 5) + ++counter * 14 * DAY);
    const [row] = await db.orm
      .insert(cycle)
      .values({
        workspaceId: f.workspaceId,
        teamId: f.teams.eng.id,
        number: 1,
        name: 'Spring',
        startsAt,
        endsAt: new Date(startsAt.getTime() + 7 * DAY),
        timezone: 'UTC',
      })
      .returning();
    if (!row) throw new Error('cycle insert returned no row');
    return { db, f, row };
  }

  const counts = { completedCount: 3, rolledOverCount: 2, scopeCount: 6 };

  it('one row per call with seq set after commit, written as the system for the cycle of a team', async () => {
    const { db, f, row } = await world();
    await db.orm.transaction(async (tx) => {
      await recordCycleEvent(tx, 'started', row, { teamKey: 'ENG' });
      const pending = await tx.select().from(event).where(eq(event.subjectId, row.id));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.seq).toBeNull(); // numbered when the transaction commits
    });
    await db.orm.transaction((tx) =>
      recordCycleEvent(tx, 'completed', row, { teamKey: 'ENG', ...counts }),
    );
    const rows = await db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, f.workspaceId), eq(event.subjectId, row.id)))
      .orderBy(event.ord);
    expect(rows.map((r) => r.type)).toEqual(['cycle.started', 'cycle.completed']);
    for (const r of rows) {
      expect(r.seq).not.toBeNull();
      expect(r).toMatchObject({
        version: 1,
        teamId: f.teams.eng.id,
        actorId: null,
        client: 'system',
        subjectType: 'cycle',
        subjectId: row.id,
      });
    }
    expect(rows[1]?.seq).toBeGreaterThan(rows[0]?.seq ?? 0);
  });

  it('the data has counts, never titles', async () => {
    const { db, f, row } = await world();
    const title = 'Secret launch plan';
    await makeIssue(db, f, f.teams.eng.id, title);
    await db.orm.transaction((tx) =>
      recordCycleEvent(tx, 'completed', row, { teamKey: 'ENG', ...counts }),
    );
    const [done] = await db.orm
      .select()
      .from(event)
      .where(and(eq(event.subjectId, row.id), eq(event.type, 'cycle.completed')));
    expect(done?.data).toEqual({
      number: 1,
      name: 'Spring',
      teamKey: 'ENG',
      completedCount: 3,
      rolledOverCount: 2,
      scopeCount: 6,
    });
    expect(JSON.stringify(done?.data)).not.toContain(title);
    await db.orm.transaction((tx) => recordCycleEvent(tx, 'started', row, { teamKey: 'ENG' }));
    const [started] = await db.orm
      .select()
      .from(event)
      .where(and(eq(event.subjectId, row.id), eq(event.type, 'cycle.started')));
    expect(started?.data).toEqual({
      number: 1,
      name: 'Spring',
      teamKey: 'ENG',
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
    });
  });

  it('a rolled back transaction leaves no event', async () => {
    const { db, row } = await world();
    await expect(
      db.orm.transaction(async (tx) => {
        await recordCycleEvent(tx, 'started', row, { teamKey: 'ENG' });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    const rows = await db.orm.select().from(event).where(eq(event.subjectId, row.id));
    expect(rows).toHaveLength(0);
  });

  it('a v1 feed read for a team token returns none of these (V1_EVENT_TYPES unchanged)', async () => {
    expect([...V1_EVENT_TYPES]).toEqual([
      'issue.created',
      'issue.updated',
      'issue.state_changed',
      'issue.assigned',
      'issue.archived',
    ]);
    const s = await harness.setup();
    const [row] = await s.db.orm
      .insert(cycle)
      .values({
        workspaceId: s.f.workspaceId,
        teamId: s.f.teams.eng.id,
        number: 1,
        startsAt: new Date(Date.UTC(2027, 3, 5)),
        endsAt: new Date(Date.UTC(2027, 3, 12)),
        timezone: 'UTC',
      })
      .returning();
    if (!row) throw new Error('cycle insert returned no row');
    await s.db.orm.transaction(async (tx) => {
      await recordCycleEvent(tx, 'started', row, { teamKey: 'ENG' });
      await recordCycleEvent(tx, 'completed', row, { teamKey: 'ENG', ...counts });
    });
    const feed = await s.call('GET', '/api/v1/events');
    expect(feed.status).toBe(200);
    const types = (feed.json.events as { type: string }[]).map((e) => e.type);
    expect(types.filter((type) => type.startsWith('cycle.'))).toEqual([]);
  });

  it('a cycle event makes no notification', async () => {
    const { db, f, row } = await world();
    await db.orm.transaction(async (tx) => {
      await recordCycleEvent(tx, 'started', row, { teamKey: 'ENG' });
      await recordCycleEvent(tx, 'completed', row, { teamKey: 'ENG', ...counts });
    });
    const read = await consumeWorkspace(db.orm, f.workspaceId, { log: () => {} });
    expect(read.processed).toBeGreaterThanOrEqual(2);
    const made = await db.orm
      .select()
      .from(notification)
      .where(eq(notification.workspaceId, f.workspaceId));
    expect(made).toEqual([]);
    const seen = await db.orm
      .select({ type: event.type })
      .from(event)
      .where(and(eq(event.workspaceId, f.workspaceId), like(event.type, 'cycle.%')));
    expect(seen).toHaveLength(2);
  });
});
