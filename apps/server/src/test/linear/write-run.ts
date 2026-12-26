// Runs of the writing steps in tests: the invented world staged once into a run of a prepared workspace, the phases
// called directly (as the runner of a later step will call them), and a fingerprint of every table outside the import
// tables, to say that a call changed nothing, or that two routes to the same end gave the same database.

import { importRun } from '@torch/shared/db/schema';
import type { ImportKind, ImportOptions } from '@torch/shared/import-access';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db, Orm } from '../../db.ts';
import { importedId } from '../../import/ids.ts';
import type { Phase, PhaseContext } from '../../import/phase.ts';
import { planPhase } from '../../import/plan.ts';
import { contextFor, copyRun, prepareWorkspace, useFileHosts } from './plan-run.ts';
import { type Staged, stageSmallWorld } from './staged.ts';

export const ALL_TEAMS = ['team-eng', 'team-ops', 'team-lab', 'team-old'];

export type World = {
  db: Db;
  staged: Staged;
  options: ImportOptions;
  workspaceId: string;
  /** The run the world was staged into. */
  runId: string;
  id(kind: ImportKind | 'service_member', externalId: string): string;
  context(
    over?: Partial<PhaseContext>,
    runId?: string,
    options?: ImportOptions,
  ): Promise<PhaseContext>;
  run(
    phase: Phase,
    over?: Partial<PhaseContext>,
    runId?: string,
    options?: ImportOptions,
  ): Promise<PhaseContext>;
  /**
   * An import run that follows a dry run the admin confirmed: the dry run is planned first, so what it lists as one more
   * person who will see a team is what the import may do.
   */
  confirmed(options?: ImportOptions): Promise<{ runId: string; dryRunId: string; options: ImportOptions }>;
  /** A new run on a copy of what the first one staged. */
  again(
    kind?: 'dry_run' | 'import',
    options?: ImportOptions,
    dryRunId?: string | null,
  ): Promise<string>;
};

export async function importWorld(
  db: Db,
  over: { teams?: string[]; options?: Partial<ImportOptions> } = {},
): Promise<World> {
  const teams = over.teams ?? ALL_TEAMS;
  const staged = await stageSmallWorld(db, { teamIds: teams });
  await prepareWorkspace(db.orm, staged);
  // The stand-in serves files from this machine; rows keep only the real host, as the database insists, and the stand-in's
  // address is written into what was staged as the real one.
  await db.orm.execute(
    sql`update import_item set payload = regexp_replace(payload::text, 'https?://127\\.0\\.0\\.1:[0-9]+', 'https://uploads.linear.app', 'g')::jsonb where run_id = ${staged.run.runId}::uuid`,
  );
  useFileHosts(['uploads.linear.app']);
  const options: ImportOptions = {
    teamIds: teams,
    privateTeamIds: [],
    emailOverrides: {},
    workspaceDocumentsTeamId: null,
    conflicts: 'keep_local',
    confirmExposure: false,
    ...over.options,
  };
  const workspaceId = staged.run.fixture.workspaceId;
  const world: World = {
    db,
    staged,
    options,
    workspaceId,
    runId: staged.run.runId,
    id: (kind, externalId) => importedId(workspaceId, kind, externalId),
    context: (extra = {}, runId = staged.run.runId, opts = options) =>
      contextFor(db.orm, runId, opts, extra),
    async run(phase, extra = {}, runId = staged.run.runId, opts = options) {
      const ctx = await contextFor(db.orm, runId, opts, extra);
      await phase(ctx);
      return ctx;
    },
    async confirmed(opts = options) {
      const confirm = { ...opts, confirmExposure: true };
      const dryRunId = await world.again('dry_run', confirm);
      await world.run(planPhase, {}, dryRunId, confirm);
      const runId = await world.again('import', confirm, dryRunId);
      return { runId, dryRunId, options: confirm };
    },
    async again(kind = 'import', opts = options, dryRunId = null) {
      // One run at a time: the ones before are over.
      await db.orm
        .update(importRun)
        .set({ status: 'done' })
        .where(
          and(
            eq(importRun.workspaceId, workspaceId),
            inArray(importRun.status, ['queued', 'running', 'paused']),
          ),
        );
      return copyRun(db.orm, staged.run.runId, kind, opts, dryRunId);
    },
  };
  return world;
}

/** A hash per table of what is stored and how many times it was written: equal before and after means "no write". */
export async function writeFingerprint(orm: Orm): Promise<Record<string, string>> {
  const names = await orm.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename not like 'import\\_%' and tablename not like '\\_\\_%' and tablename <> 'audit_log' order by 1`,
  );
  const out: Record<string, string> = {};
  for (const { tablename } of names.rows) {
    const hash = await orm.execute<{ h: string }>(
      sql.raw(
        `select md5(coalesce(string_agg(ctid::text || ':' || xmin::text, ',' order by ctid::text), '')) as h from "${tablename}"`,
      ),
    );
    out[tablename] = hash.rows[0]?.h ?? '';
  }
  return out;
}

/** Tables whose ids the database draws by itself: the id says nothing about what the row is. */
const DRAWN_IDS = new Set(['external_ref', 'issue_activity', 'event', 'comment_edit']);

/**
 * What is stored, without what only says when the run happened and which row ids the database drew by itself: two
 * routes to the same end (one clean run, a run killed and resumed) must give the same text for every table.
 */
export async function contentDump(orm: Orm): Promise<Record<string, string>> {
  const names = await orm.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename not like 'import\\_%' and tablename not like '\\_\\_%' and tablename not in ('audit_log', 'event_sequence', 'idempotency_key', 'session', 'login_token') order by 1`,
  );
  const out: Record<string, string> = {};
  for (const { tablename } of names.rows) {
    const drawn = DRAWN_IDS.has(tablename) ? " - 'id'" : '';
    const rows = await orm.execute<{ t: string }>(
      sql.raw(
        `select to_jsonb(x) - 'created_at' - 'recorded_at' - 'ord' - 'seq' - 'occurred_at' - 'ready_at'${drawn} as t from "${tablename}" x`,
      ),
    );
    out[tablename] = rows.rows
      .map((r) => JSON.stringify(r.t))
      .sort()
      .join('\n');
  }
  return out;
}

/** Changes what a run staged for one object: the top-level keys of the payload are replaced by the ones given. */
export async function patchStaged(
  orm: Orm,
  runId: string,
  kind: string,
  externalId: string,
  patch: Record<string, unknown>,
  columns: { teamExternalId?: string } = {},
): Promise<void> {
  await orm.execute(
    sql`update import_item set payload = payload || ${JSON.stringify(patch)}::jsonb,
        team_external_id = coalesce(${columns.teamExternalId ?? null}, team_external_id)
      where run_id = ${runId}::uuid and kind = ${kind} and external_id = ${externalId}`,
  );
}

/** Takes objects out of what a run staged: the source no longer returns them. */
export async function dropStaged(
  orm: Orm,
  runId: string,
  kind: string,
  externalIds: readonly string[],
): Promise<void> {
  const { importItem } = await import('@torch/shared/db/schema');
  const { and, eq, inArray } = await import('drizzle-orm');
  await orm
    .delete(importItem)
    .where(
      and(
        eq(importItem.runId, runId),
        eq(importItem.kind, kind as never),
        inArray(importItem.externalId, [...externalIds]),
      ),
    );
}
