// The data steps of the migrations that carry them, run on a database that is already migrated: the statements are read
// from the migration files and applied to rows made to look like a database from before the step (a team with two
// states whose names differ only by case; issues already in a started, completed or canceled state).
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { notification } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createDb } from '../db.ts';
import { releaseDue } from '../handoffs/release.ts';
import { at, clock, send } from '../handoffs/test-helpers.ts';
import { consumeAll, consumeWorkspace } from '../notifications/consume.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { runMigrations } from './migrate.ts';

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

const migrationsDir = fileURLToPath(new URL('../../migrations', import.meta.url));

async function migrateUpTo(url: string, lastTag: string): Promise<void> {
  const copy = mkdtempSync(join(tmpdir(), 'torch-migrations-'));
  try {
    cpSync(migrationsDir, copy, { recursive: true });
    const journalPath = join(copy, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: { tag: string }[];
    };
    const cut = journal.entries.findIndex((entry) => entry.tag === lastTag);
    expect(cut).toBeGreaterThanOrEqual(0);
    journal.entries = journal.entries.slice(0, cut + 1);
    writeFileSync(journalPath, JSON.stringify(journal));
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    try {
      await migrate(drizzle({ client: pool }), { migrationsFolder: copy });
    } finally {
      await pool.end();
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

// A database really built by the earlier migrations, then moved forward by one: the journal is cut after `tag`, the
// database is migrated with the cut copy, filled through SQL that only knows the old columns, and the full set is applied.
describe.skipIf(!databaseUrl)('0012 on a database made by 0011', () => {
  it('leaves every issue without a cycle, project or milestone and every team on the defaults', async () => {
    const base = new URL(process.env.DATABASE_URL as string);
    const baseName = base.pathname.replace(/^\//, '').replace(/[^a-z0-9_]/gi, '_');
    const name = `${baseName}_mig_${randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: base.toString() });
    admin.on('error', () => {});
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(base.toString());
    url.pathname = `/${name}`;
    try {
      await migrateUpTo(url.toString(), '0011_handoffs');
      const db = new pg.Client({ connectionString: url.toString() });
      await db.connect();
      try {
        const before = await db.query(
          `select 1 from information_schema.columns where table_name = 'issue' and column_name = 'cycle_id'`,
        );
        expect(before.rowCount).toBe(0);

        const ws = await db.query<{ id: string }>(
          `insert into workspace (name, slug) values ('Old', 'old-workspace') returning id`,
        );
        const workspaceId = ws.rows[0]?.id;
        const owner = await db.query<{ id: string }>(
          `insert into member (workspace_id, email, name, handle, role)
           values ($1, 'owner@example.test', 'Owner', 'owner', 'owner') returning id`,
          [workspaceId],
        );
        const ownerId = owner.rows[0]?.id;
        const sizes: Record<string, number> = { AAA: 8, BBB: 7, CCC: 5 };
        for (const [key, count] of Object.entries(sizes)) {
          const t = await db.query<{ id: string }>(
            `insert into team (workspace_id, key, name) values ($1, $2, $2) returning id`,
            [workspaceId, key],
          );
          const teamId = t.rows[0]?.id;
          const s = await db.query<{ id: string }>(
            `insert into workflow_state (workspace_id, team_id, name, type, position)
             values ($1, $2, 'Backlog', 'backlog', 1) returning id`,
            [workspaceId, teamId],
          );
          const stateId = s.rows[0]?.id;
          for (let n = 1; n <= count; n++) {
            await db.query(
              `insert into issue (workspace_id, team_id, number, title, state_id, creator_id)
               values ($1, $2, $3, $4, $5, $6)`,
              [workspaceId, teamId, n, `Issue ${key}-${n}`, stateId, ownerId],
            );
          }
        }
        const issueColumns = `id, team_id, number, title, state_id, priority, estimate, updated_at, created_at`;
        const issuesBefore = await db.query(`select ${issueColumns} from issue order by id`);
        expect(issuesBefore.rowCount).toBe(20);
        const teamColumns = `id, key, name, private, issue_counter`;
        const teamsBefore = await db.query(`select ${teamColumns} from team order by id`);

        await runMigrations(url.toString());

        const links = await db.query(
          `select cycle_id, project_id, project_milestone_id from issue`,
        );
        expect(links.rowCount).toBe(20);
        for (const row of links.rows) {
          expect(row).toEqual({ cycle_id: null, project_id: null, project_milestone_id: null });
        }
        const settings = await db.query(
          `select timezone, cycles_enabled, cycle_weeks, cycle_start_weekday, cycle_start_minute,
                  cycle_upcoming, triage_enabled, estimate_scale from team`,
        );
        expect(settings.rowCount).toBe(3);
        for (const row of settings.rows) {
          expect(row).toEqual({
            timezone: 'UTC',
            cycles_enabled: false,
            cycle_weeks: 2,
            cycle_start_weekday: 1,
            cycle_start_minute: 0,
            cycle_upcoming: 2,
            triage_enabled: false,
            estimate_scale: 'fibonacci',
          });
        }
        // Nothing else changed, and the new tables start empty.
        const issuesAfter = await db.query(`select ${issueColumns} from issue order by id`);
        expect(issuesAfter.rows).toEqual(issuesBefore.rows);
        const teamsAfter = await db.query(`select ${teamColumns} from team order by id`);
        expect(teamsAfter.rows).toEqual(teamsBefore.rows);
        for (const table of ['cycle', 'cycle_day', 'project', 'project_team', 'initiative']) {
          const rows = await db.query(`select count(*)::int as n from ${table}`);
          expect(rows.rows[0]?.n).toBe(0);
        }
        // A second run changes nothing.
        const journalBefore = await db.query(
          'select id, hash from drizzle.__drizzle_migrations order by id',
        );
        await runMigrations(url.toString());
        const journalAfter = await db.query(
          'select id, hash from drizzle.__drizzle_migrations order by id',
        );
        expect(journalAfter.rows).toEqual(journalBefore.rows);
      } finally {
        await db.end();
      }
    } finally {
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  });
});

// The upgrade of a workspace that already has history: its notification cursor starts at the head of its log, so the
// first run after the upgrade does not notify for everything that happened before.
describe.skipIf(!databaseUrl)('0014 on a database made by 0013', () => {
  it('starts every existing workspace at the head of its events, and a new event or workspace still notifies', async () => {
    const base = new URL(process.env.DATABASE_URL as string);
    const baseName = base.pathname.replace(/^\//, '').replace(/[^a-z0-9_]/gi, '_');
    const name = `${baseName}_mig_${randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: base.toString() });
    admin.on('error', () => {});
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(base.toString());
    url.pathname = `/${name}`;
    try {
      await migrateUpTo(url.toString(), '0013_handoff_files');
      const old = new pg.Client({ connectionString: url.toString() });
      await old.connect();
      try {
        const one = async (text: string, values: unknown[] = []): Promise<string> => {
          const result = await old.query<{ id: string }>(text, values);
          const id = result.rows[0]?.id;
          if (!id) throw new Error('insert returned no row');
          return id;
        };
        const workspaceId = await one(
          `insert into workspace (name, slug) values ('Old', 'old-workspace') returning id`,
        );
        const ownerId = await one(
          `insert into member (workspace_id, email, name, handle, role)
           values ($1, 'owner@example.test', 'Owner', 'owner', 'owner') returning id`,
          [workspaceId],
        );
        const assigneeId = await one(
          `insert into member (workspace_id, email, name, handle, role)
           values ($1, 'member@example.test', 'Member', 'member', 'member') returning id`,
          [workspaceId],
        );
        const teamId = await one(
          `insert into team (workspace_id, key, name) values ($1, 'OLD', 'Old') returning id`,
          [workspaceId],
        );
        const stateId = await one(
          `insert into workflow_state (workspace_id, team_id, name, type, position)
           values ($1, $2, 'Backlog', 'backlog', 1) returning id`,
          [workspaceId, teamId],
        );
        const issueId = await one(
          `insert into issue (workspace_id, team_id, number, title, state_id, creator_id)
           values ($1, $2, 1, 'Old issue', $3, $4) returning id`,
          [workspaceId, teamId, stateId, ownerId],
        );
        const assigned = (n: number) =>
          old.query(
            `insert into event (workspace_id, team_id, type, version, client, actor_id, subject_type, subject_id, data)
             values ($1, $2, 'issue.assigned', 1, 'web', $3, 'issue', $4, $5::jsonb)`,
            [
              workspaceId,
              teamId,
              ownerId,
              issueId,
              JSON.stringify({ changes: { assigneeId: { before: null, after: assigneeId } }, n }),
            ],
          );
        // History: three past assignments.
        for (const n of [1, 2, 3]) await assigned(n);
        const head = await old.query<{ last_seq: string }>(
          'select last_seq from event_sequence where workspace_id = $1',
          [workspaceId],
        );
        expect(head.rows[0]?.last_seq).toBe('3');
        const before = await old.query(`select to_regclass('notification_cursor') as t`);
        expect(before.rows[0]?.t).toBeNull();

        await runMigrations(url.toString());

        const cursor = await old.query<{ last_seq: string }>(
          'select last_seq from notification_cursor where workspace_id = $1',
          [workspaceId],
        );
        expect(cursor.rows).toEqual([{ last_seq: '3' }]);

        const db = createDb(url.toString());
        try {
          // The first run after the upgrade tells nobody about the past.
          const first = await consumeAll(db.orm, { log: () => {} });
          expect(first.failed).toEqual([]);
          expect(await db.orm.select().from(notification)).toEqual([]);

          // A new event after the upgrade does notify.
          await assigned(4);
          await consumeAll(db.orm, { log: () => {} });
          const after = await db.orm.select().from(notification);
          expect(after.map((row) => [row.recipientId, row.kind, row.issueId])).toEqual([
            [assigneeId, 'assigned', issueId],
          ]);

          // A workspace made after the upgrade has no cursor row and still gets its first handoff notification.
          const f = await createWorkspaceFixture(db.orm);
          const sent = await send({ db, f }, 'owner', ['member']);
          await releaseDue(db.orm, { now: clock(at(61)), workspaceId: f.workspaceId });
          const none = await old.query(
            'select 1 from notification_cursor where workspace_id = $1',
            [f.workspaceId],
          );
          expect(none.rowCount).toBe(0);
          await consumeWorkspace(db.orm, f.workspaceId, { log: () => {} });
          const fresh = await db.orm
            .select()
            .from(notification)
            .where(eq(notification.workspaceId, f.workspaceId));
          expect(fresh.map((row) => [row.recipientId, row.kind, row.handoffId])).toEqual([
            [f.members.member.id, 'handoff_received', sent.id],
          ]);
        } finally {
          await db.close();
        }
      } finally {
        await old.end();
      }
    } finally {
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  });
});
