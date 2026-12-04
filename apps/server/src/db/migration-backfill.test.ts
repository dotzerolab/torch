// The data steps of the migrations that carry them, run on a database that is already migrated: the statements are read
// from the migration files and applied to rows made to look like a database from before the step (a team with two
// states whose names differ only by case; issues already in a started, completed or canceled state).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[db/migration-backfill.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const statementsOf = (file: string): string[] =>
  readFileSync(fileURLToPath(new URL(`../../migrations/${file}`, import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);

describe.skipIf(!databaseUrl)('migration data steps', () => {
  const getDb = useSharedDatabase();

  it('0004 renames states that differ only by case before the unique index is created', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'MIG');
    const statements = statementsOf('0004_workflow_state_archive.sql');
    const create = statements.find((statement) => statement.startsWith('CREATE UNIQUE INDEX'));
    const rename = statements.find((statement) => statement.startsWith('UPDATE "workflow_state"'));
    expect(create).toBeDefined();
    expect(rename).toBeDefined();
    if (!create || !rename) return;
    // A database from before the step: the case-sensitive rule only.
    await db.pool.query('drop index workflow_state_team_name_unique');
    try {
      for (const name of ['Review', 'REVIEW', 'review']) {
        await db.pool.query(
          `insert into workflow_state (workspace_id, team_id, name, type, position)
           values ($1, $2, $3, 'started', 9)`,
          [f.workspaceId, t.team.id, name],
        );
      }
      await db.pool.query(rename);
      const { rows } = await db.pool.query<{ name: string }>(
        `select name from workflow_state where team_id = $1 and lower(name) like 'review%' order by created_at, id`,
        [t.team.id],
      );
      expect(rows).toHaveLength(3);
      expect(rows[0]?.name).toBe('Review');
      expect(new Set(rows.map((row) => row.name.toLowerCase())).size).toBe(3);
      // The index can now be created.
      await db.pool.query(create);
    } finally {
      await db.pool.query(
        `delete from workflow_state where team_id = $1 and lower(name) like 'review%'`,
        [t.team.id],
      );
      await db.pool.query('drop index if exists workflow_state_team_name_unique');
      await db.pool.query(create);
    }
  });

  it('0002 sets started_at, completed_at and canceled_at from updated_at for issues already in those states', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'MIB');
    const inState = {
      started: await makeIssue(db, f, t.team.id, 'S', { stateId: t.stateId('started') }),
      completed: await makeIssue(db, f, t.team.id, 'C', { stateId: t.stateId('completed') }),
      canceled: await makeIssue(db, f, t.team.id, 'X', { stateId: t.stateId('canceled') }),
      unstarted: await makeIssue(db, f, t.team.id, 'U', { stateId: t.stateId('unstarted') }),
    };
    // From before the step: no timestamps at all, an old updated_at.
    await db.pool.query(
      `update issue set started_at = null, completed_at = null, canceled_at = null,
              updated_at = '2026-01-02T03:04:05Z' where team_id = $1`,
      [t.team.id],
    );
    const backfill = statementsOf('0002_issue_fields_labels_relations.sql').filter((statement) =>
      statement.startsWith('UPDATE "issue"'),
    );
    expect(backfill.length).toBeGreaterThan(0);
    for (const statement of backfill) await db.pool.query(statement);

    const { rows } = await db.pool.query<{
      id: string;
      started_at: Date | null;
      completed_at: Date | null;
      canceled_at: Date | null;
    }>('select id, started_at, completed_at, canceled_at from issue where team_id = $1', [
      t.team.id,
    ]);
    const of = (id: string) => rows.find((row) => row.id === id);
    const stamp = new Date('2026-01-02T03:04:05Z').getTime();
    expect(of(inState.started.id)?.started_at?.getTime()).toBe(stamp);
    expect(of(inState.completed.id)?.completed_at?.getTime()).toBe(stamp);
    expect(of(inState.canceled.id)?.canceled_at?.getTime()).toBe(stamp);
    expect(of(inState.started.id)?.completed_at).toBeNull();
    expect(of(inState.unstarted.id)).toMatchObject({
      started_at: null,
      completed_at: null,
      canceled_at: null,
    });
  });

  it('0009 numbers the events of each workspace 1..n by occurred_at then id and counts them in event_sequence', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    // Leading comment lines belong to the statement that follows them.
    const code = (statement: string) => statement.replace(/^(--[^\n]*\n)+/, '');
    const backfill = statementsOf('0009_event_sequence.sql')
      .map(code)
      .filter(
        (statement) =>
          statement.startsWith('UPDATE "event"') ||
          statement.startsWith('INSERT INTO "event_sequence"'),
      );
    expect(backfill).toHaveLength(2);

    // Ids are chosen so that the order of insertion, of occurred_at and of id all differ.
    const same = '2026-01-02T03:04:05Z';
    const rows: { workspace: string; id: string; at: string }[] = [
      { workspace: a.workspaceId, id: '00000000-0000-4000-8000-00000000000c', at: same },
      { workspace: a.workspaceId, id: '00000000-0000-4000-8000-00000000000a', at: same },
      {
        workspace: a.workspaceId,
        id: '00000000-0000-4000-8000-00000000000b',
        at: '2026-01-01T00:00:00Z',
      },
      { workspace: b.workspaceId, id: '00000000-0000-4000-8000-00000000000e', at: same },
      { workspace: b.workspaceId, id: '00000000-0000-4000-8000-00000000000d', at: same },
    ];
    for (const row of rows) {
      await db.pool.query(
        `insert into event (id, workspace_id, type, version, occurred_at, client, subject_type, subject_id)
         values ($1, $2, 'issue.created', 1, $3, 'system', 'issue', gen_random_uuid())`,
        [row.id, row.workspace, row.at],
      );
    }
    // A database from before the step: no numbers and no sequence rows anywhere (the other tests of this file wrote events).
    const ids = rows.map((row) => row.id);
    await db.pool.query('update event set seq = null');
    await db.pool.query('delete from event_sequence');

    for (const statement of backfill) await db.pool.query(statement);

    const numbered = await db.pool.query<{ workspace_id: string; id: string; seq: string }>(
      'select workspace_id, id, seq from event where id = any($1::uuid[]) order by workspace_id, seq',
      [ids],
    );
    const inOrder = (workspace: string) =>
      numbered.rows
        .filter((row) => row.workspace_id === workspace)
        .map((row) => `${row.seq}:${row.id.slice(-1)}`);
    expect(inOrder(a.workspaceId)).toEqual(['1:b', '2:a', '3:c']);
    expect(inOrder(b.workspaceId)).toEqual(['1:d', '2:e']);
    const sequence = await db.pool.query<{
      workspace_id: string;
      last_seq: string;
      pruned_through: string;
    }>(
      'select workspace_id, last_seq, pruned_through from event_sequence where workspace_id = any($1::uuid[]) order by last_seq desc',
      [[a.workspaceId, b.workspaceId]],
    );
    expect(sequence.rows).toEqual([
      { workspace_id: a.workspaceId, last_seq: '3', pruned_through: '0' },
      { workspace_id: b.workspaceId, last_seq: '2', pruned_through: '0' },
    ]);
  });
});
