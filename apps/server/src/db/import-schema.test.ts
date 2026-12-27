// The tables of the import (migration 0018): what the database itself refuses, whatever the application code does.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  embeddedFile,
  externalRef,
  importConnection,
  importItem,
  importNote,
  importRun,
  team,
} from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { createWorkspaceFixture, pgErrorCode, type WorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

const outcome = (insertion: PromiseLike<unknown>) =>
  Promise.resolve(insertion)
    .then(() => 'inserted')
    .catch((error) => pgErrorCode(error) ?? 'unknown error');

const inFuture = (hours = 24) => new Date(Date.now() + hours * 3_600_000);

const connectionRow = (
  f: WorkspaceFixture,
  over: Partial<typeof importConnection.$inferInsert> = {},
): typeof importConnection.$inferInsert => ({
  workspaceId: f.workspaceId,
  source: 'linear',
  orgId: 'org-1',
  orgName: 'Example Org',
  orgUrlKeys: ['example'],
  keyOwnerName: 'Example Person',
  createdBy: f.members.owner.id,
  expiresAt: inFuture(),
  ...over,
});

const runRow = (
  f: WorkspaceFixture,
  connectionId: string,
  over: Partial<typeof importRun.$inferInsert> = {},
): typeof importRun.$inferInsert => ({
  workspaceId: f.workspaceId,
  connectionId,
  kind: 'dry_run',
  options: {},
  optionsHash: 'a'.repeat(64),
  startedBy: f.members.owner.id,
  ...over,
});

async function insertConnection(db: Db, f: WorkspaceFixture) {
  const [row] = await db.orm.insert(importConnection).values(connectionRow(f)).returning();
  if (!row) throw new Error('connection insert returned no row');
  return row;
}

async function insertRun(
  db: Db,
  f: WorkspaceFixture,
  connectionId: string,
  over: Partial<typeof importRun.$inferInsert> = {},
) {
  const [row] = await db.orm
    .insert(importRun)
    .values(runRow(f, connectionId, over))
    .returning();
  if (!row) throw new Error('run insert returned no row');
  return row;
}

describe.skipIf(!databaseUrl)('import tables (Postgres)', () => {
  const database = useSharedDatabase();

  describe('team.moving_from', () => {
    it('is empty by default and takes only a known source', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const [before] = await db.orm.select().from(team).where(eq(team.id, f.teams.eng.id));
      expect(before?.movingFrom).toBeNull();

      await expect(
        outcome(
          db.orm.update(team).set({ movingFrom: 'linear' }).where(eq(team.id, f.teams.eng.id)),
        ),
      ).resolves.toBe('inserted');
      await expect(
        outcome(
          db.orm
            .update(team)
            .set({ movingFrom: 'other' as 'linear' })
            .where(eq(team.id, f.teams.ops.id)),
        ),
      ).resolves.toBe('23514');
    });
  });

  describe('external_ref.base', () => {
    it('keeps the fingerprints of the last import as JSON', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const [row] = await db.orm
        .insert(externalRef)
        .values({
          workspaceId: f.workspaceId,
          subjectType: 'issue',
          subjectId: f.issues.eng[0]?.id ?? f.teams.eng.id,
          source: 'linear',
          externalId: 'ext-1',
          base: { title: 'f1', labels: ['a', 'b'] },
        })
        .returning();
      expect(row?.base).toEqual({ title: 'f1', labels: ['a', 'b'] });
    });
  });

  describe('import_connection', () => {
    it('a second open connection of one workspace is refused by the index', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      await insertConnection(db, f);

      await expect(outcome(db.orm.insert(importConnection).values(connectionRow(f)))).resolves.toBe(
        '23505',
      );
    });

    it('an ended connection frees the place, and another workspace is not in the way', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const g = await createWorkspaceFixture(db.orm);
      const first = await insertConnection(db, f);
      await insertConnection(db, g);

      await db.orm
        .update(importConnection)
        .set({ endedAt: new Date() })
        .where(eq(importConnection.id, first.id));

      await expect(outcome(db.orm.insert(importConnection).values(connectionRow(f)))).resolves.toBe(
        'inserted',
      );
    });

    it('takes only a known source and a creator of the same workspace', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const g = await createWorkspaceFixture(db.orm);

      await expect(
        outcome(
          db.orm.insert(importConnection).values(connectionRow(f, { source: 'other' as 'linear' })),
        ),
      ).resolves.toBe('23514');
      await expect(
        outcome(
          db.orm
            .insert(importConnection)
            .values(connectionRow(f, { createdBy: g.members.owner.id })),
        ),
      ).resolves.toBe('23503');
    });
  });

  describe('import_run', () => {
    it('a second active run of one workspace is refused by the index, in each active status', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const connection = await insertConnection(db, f);
      const first = await insertRun(db, f, connection.id, { status: 'queued' });

      for (const status of ['queued', 'running', 'paused'] as const) {
        await expect(
          outcome(db.orm.insert(importRun).values(runRow(f, connection.id, { status }))),
        ).resolves.toBe('23505');
      }

      // Once the first one has ended, the next may start; ended runs pile up freely.
      await db.orm.update(importRun).set({ status: 'done' }).where(eq(importRun.id, first.id));
      await expect(
        outcome(db.orm.insert(importRun).values(runRow(f, connection.id, { status: 'running' }))),
      ).resolves.toBe('inserted');
      await expect(
        outcome(db.orm.insert(importRun).values(runRow(f, connection.id, { status: 'failed' }))),
      ).resolves.toBe('inserted');
    });

    it('refuses an unknown kind, status or phase, and an error code over 64 characters', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const connection = await insertConnection(db, f);
      const ended = { status: 'failed' } as const;

      await expect(
        outcome(
          db.orm
            .insert(importRun)
            .values(runRow(f, connection.id, { ...ended, kind: 'x' as 'import' })),
        ),
      ).resolves.toBe('23514');
      await expect(
        outcome(
          db.orm.insert(importRun).values(runRow(f, connection.id, { status: 'x' as 'failed' })),
        ),
      ).resolves.toBe('23514');
      await expect(
        outcome(
          db.orm
            .insert(importRun)
            .values(runRow(f, connection.id, { ...ended, phase: 'x' as 'fetch' })),
        ),
      ).resolves.toBe('23514');
      await expect(
        outcome(
          db.orm
            .insert(importRun)
            .values(runRow(f, connection.id, { ...ended, errorCode: 'e'.repeat(65) })),
        ),
      ).resolves.toBe('23514');
    });

    it('cannot point at the connection or the starter of another workspace', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const g = await createWorkspaceFixture(db.orm);
      const connection = await insertConnection(db, f);
      const other = await insertConnection(db, g);

      await expect(
        outcome(db.orm.insert(importRun).values(runRow(f, other.id, { status: 'failed' }))),
      ).resolves.toBe('23503');
      await expect(
        outcome(
          db.orm
            .insert(importRun)
            .values(runRow(f, connection.id, { status: 'failed', startedBy: g.members.owner.id })),
        ),
      ).resolves.toBe('23503');
    });

    it('an import points at the dry run of its own workspace only', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const g = await createWorkspaceFixture(db.orm);
      const connection = await insertConnection(db, f);
      const otherConnection = await insertConnection(db, g);
      const dry = await insertRun(db, f, connection.id, { status: 'done' });
      const foreign = await insertRun(db, g, otherConnection.id, { status: 'done' });

      await expect(
        outcome(
          db.orm
            .insert(importRun)
            .values(runRow(f, connection.id, { kind: 'import', dryRunId: dry.id })),
        ),
      ).resolves.toBe('inserted');
      await db.orm.update(importRun).set({ status: 'done' }).where(eq(importRun.kind, 'import'));
      await expect(
        outcome(
          db.orm
            .insert(importRun)
            .values(runRow(f, connection.id, { kind: 'import', dryRunId: foreign.id })),
        ),
      ).resolves.toBe('23503');
    });
  });

  describe('import_item and import_note', () => {
    it('an item is one row per run, kind and external id, and keeps the order it arrived in', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const connection = await insertConnection(db, f);
      const run = await insertRun(db, f, connection.id);
      const item = (externalId: string, kind: 'issue' | 'user' = 'issue') => ({
        workspaceId: f.workspaceId,
        runId: run.id,
        kind,
        externalId,
        payload: { id: externalId },
      });

      await db.orm.insert(importItem).values([item('b'), item('a')]);
      await expect(outcome(db.orm.insert(importItem).values(item('a')))).resolves.toBe('23505');
      await expect(outcome(db.orm.insert(importItem).values(item('a', 'user')))).resolves.toBe(
        'inserted',
      );
      await expect(
        outcome(db.orm.insert(importItem).values({ ...item('c'), kind: 'x' as 'issue' })),
      ).resolves.toBe('23514');

      const rows = await db.orm.select().from(importItem).where(eq(importItem.runId, run.id));
      const bySeq = [...rows].sort((x, y) => Number(x.seq) - Number(y.seq));
      expect(bySeq.map((r) => `${r.kind}:${r.externalId}`)).toEqual([
        'issue:b',
        'issue:a',
        'user:a',
      ]);
    });

    it('takes the three staged kinds that are never counted in an item, and refuses them in a note', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const connection = await insertConnection(db, f);
      const run = await insertRun(db, f, connection.id);

      for (const kind of ['membership', 'initiative_project', 'initiative_update'] as const) {
        await expect(
          outcome(
            db.orm.insert(importItem).values({
              workspaceId: f.workspaceId,
              runId: run.id,
              kind,
              externalId: kind,
              payload: {},
            }),
          ),
        ).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm.insert(importNote).values({
              workspaceId: f.workspaceId,
              runId: run.id,
              code: 'not_imported',
              severity: 'info',
              kind: kind as 'issue',
            }),
          ),
        ).resolves.toBe('23514');
      }
    });

    it('items and notes of another workspace cannot hang on this run, and go with the run', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const g = await createWorkspaceFixture(db.orm);
      const connection = await insertConnection(db, f);
      const run = await insertRun(db, f, connection.id, { status: 'done' });

      await expect(
        outcome(
          db.orm.insert(importItem).values({
            workspaceId: g.workspaceId,
            runId: run.id,
            kind: 'issue',
            externalId: 'x',
            payload: {},
          }),
        ),
      ).resolves.toBe('23503');
      await expect(
        outcome(
          db.orm.insert(importNote).values({
            workspaceId: g.workspaceId,
            runId: run.id,
            code: 'conflict',
            severity: 'warning',
          }),
        ),
      ).resolves.toBe('23503');

      await db.orm.insert(importItem).values({
        workspaceId: f.workspaceId,
        runId: run.id,
        kind: 'issue',
        externalId: 'x',
        payload: {},
      });
      await db.orm.insert(importNote).values({
        workspaceId: f.workspaceId,
        runId: run.id,
        code: 'conflict',
        severity: 'warning',
      });
      await expect(
        outcome(
          db.orm.insert(importNote).values({
            workspaceId: f.workspaceId,
            runId: run.id,
            code: 'conflict',
            severity: 'loud' as 'info',
          }),
        ),
      ).resolves.toBe('23514');

      await db.orm.delete(importRun).where(eq(importRun.id, run.id));
      expect(await db.orm.select().from(importItem).where(eq(importItem.runId, run.id))).toEqual(
        [],
      );
      expect(await db.orm.select().from(importNote).where(eq(importNote.runId, run.id))).toEqual(
        [],
      );
    });
  });

  describe('embedded_file', () => {
    const fileRow = (
      f: WorkspaceFixture,
      over: Partial<typeof embeddedFile.$inferInsert> = {},
    ): typeof embeddedFile.$inferInsert => ({
      workspaceId: f.workspaceId,
      ownerType: 'issue',
      ownerId: f.teams.eng.id,
      sourceKey: 'https://uploads.linear.app/example/file-1',
      ...over,
    });

    it('a source key on another host is refused', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);

      for (const sourceKey of [
        'https://example.test/file',
        'http://uploads.linear.app/file',
        'https://uploads.linear.app.example.test/file',
        'https://uploadsXlinear.app/file',
        'file:///etc/passwd',
      ]) {
        await expect(
          outcome(db.orm.insert(embeddedFile).values(fileRow(f, { sourceKey }))),
        ).resolves.toBe('23514');
      }
      await expect(
        outcome(db.orm.insert(embeddedFile).values(fileRow(f, { sourceKey: 'text:abc' }))),
      ).resolves.toBe('inserted');
      await expect(outcome(db.orm.insert(embeddedFile).values(fileRow(f)))).resolves.toBe(
        'inserted',
      );
    });

    it('ready without a name, a size or a storage key is refused', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const ready = {
        status: 'ready',
        fileName: 'a.png',
        sizeBytes: 12,
        storageKey: 'workspaces/x/imported/a',
        readyAt: new Date(),
      } as const;

      for (const [i, hole] of (['fileName', 'sizeBytes', 'storageKey'] as const).entries()) {
        await expect(
          outcome(
            db.orm
              .insert(embeddedFile)
              .values(fileRow(f, { ...ready, [hole]: null, sourceKey: `text:hole-${i}` })),
          ),
        ).resolves.toBe('23514');
      }
      await expect(
        outcome(db.orm.insert(embeddedFile).values(fileRow(f, { ...ready, sourceKey: 'text:ok' }))),
      ).resolves.toBe('inserted');
    });

    it('one source key per owner, and an unknown owner type or status is refused', async () => {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      await db.orm.insert(embeddedFile).values(fileRow(f));

      await expect(outcome(db.orm.insert(embeddedFile).values(fileRow(f)))).resolves.toBe('23505');
      await expect(
        outcome(db.orm.insert(embeddedFile).values(fileRow(f, { ownerType: 'x' as 'issue' }))),
      ).resolves.toBe('23514');
      await expect(
        outcome(
          db.orm
            .insert(embeddedFile)
            .values(fileRow(f, { sourceKey: 'text:s', status: 'x' as 'pending' })),
        ),
      ).resolves.toBe('23514');
    });
  });
});

describe('sync shapes', () => {
  it('no sync shape names an import table, embedded_file or external_ref, and only the team shape names the hold', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'sync');
    const sources = readdirSync(dir).filter(
      (name) => name.endsWith('.ts') && !name.includes('.test.'),
    );
    expect(sources.length).toBeGreaterThan(0);
    const forbidden = [
      'import_connection',
      'import_run',
      'import_item',
      'import_note',
      'embedded_file',
      'external_ref',
      'movingFrom',
    ];
    for (const name of sources) {
      const text = readFileSync(join(dir, name), 'utf8');
      for (const word of forbidden) expect(text, `${name} mentions ${word}`).not.toContain(word);
      // The screens refuse a new issue in a held team before the server has to, so the team row carries the hold, as a column of
      // the team shape and nowhere else.
      if (name === 'shapes.ts') expect(text.match(/moving_from/g)).toHaveLength(2);
      else expect(text, `${name} mentions moving_from`).not.toContain('moving_from');
    }
  });
});
