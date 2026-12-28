// Runs of the writing steps in tests: the invented world staged once into a run of a prepared workspace, the phases
// called directly (as the runner of a later step will call them), and a fingerprint of every table outside the import
// tables, to say that a call changed nothing, or that two routes to the same end gave the same database.

import { importRun } from '@torch/shared/db/schema';
import { IMPORT_KINDS, type ImportKind, type ImportOptions } from '@torch/shared/import-access';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db, Orm } from '../../db.ts';
import { loadHere } from '../../import/here.ts';
import { importedId } from '../../import/ids.ts';
import { fingerprint } from '../../import/merge.ts';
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
  confirmed(
    options?: ImportOptions,
  ): Promise<{ runId: string; dryRunId: string; options: ImportOptions }>;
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
/** Tables whose `created_at` and `updated_at` come from the source: the rest say when the run wrote them. */
const SOURCE_TIMES = new Set([
  'issue',
  'comment',
  'project',
  'project_milestone',
  'project_update',
  'initiative',
  'document',
  'issue_relation',
  'issue_link',
  'saved_view',
  'issue_activity',
]);
/** Tables nothing of the import writes into, or that only say when somebody was here. */
const NOT_COMPARED = new Set([
  'audit_log',
  'event_sequence',
  'idempotency_key',
  'session',
  'login_token',
  'email_outbox',
  'notification',
  'notification_cursor',
]);
const sortLists = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const items = value.map(sortLists);
    return items.every((x) => typeof x === 'string') ? [...(items as string[])].sort() : items;
  }
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sortLists(v)]));
  return value;
};
const UUID_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/**
 * What is stored for this workspace, in a form two worlds can be compared in: every id that follows from the source
 * (the ones `importedId` makes) and every id of the fixture is replaced by what it stands for, the ids the database drew
 * by itself and the moments that say when a run happened are left out, rows are sorted. An id nobody can name stops the
 * call: it would make a comparison say yes or no for no reason.
 */
export async function contentDump(
  world: World,
  over: {
    /** The objects of the source whose ids may appear, for a move whose staged copy is already gone. */
    items?: { kind: string; external_id: string }[];
    /** Rows of the workspace the test made itself, by the name it gives them. */
    aliases?: ReadonlyMap<string, string>;
  } = {},
): Promise<Record<string, string>> {
  const { orm } = world.db;
  const w = world.workspaceId;
  const layout = world.staged.run.fixture;
  const alias = new Map<string, string>([[w, 'W']]);
  for (const [role, row] of Object.entries(layout.members)) alias.set(row.id, `fx:member:${role}`);
  for (const [key, row] of Object.entries(layout.teams)) alias.set(row.id, `fx:team:${key}`);
  for (const [teamKey, states] of Object.entries(layout.states))
    for (const [type, row] of Object.entries(states))
      alias.set(row.id, `fx:state:${teamKey}:${type}`);
  for (const [teamKey, rows] of Object.entries(layout.issues))
    for (const [i, row] of rows.entries()) alias.set(row.id, `fx:issue:${teamKey}:${i}`);
  const items = await orm.execute<{ kind: string; external_id: string }>(
    sql`select kind, external_id from import_item where run_id = ${world.runId}::uuid`,
  );
  for (const [id, name] of over.aliases ?? []) alias.set(id, name);
  for (const { kind, external_id } of over.items ?? items.rows) {
    // Some staged kinds (a membership, a project of an initiative) are no object of their own and have no id here.
    if (!(IMPORT_KINDS as readonly string[]).includes(kind)) continue;
    alias.set(world.id(kind as ImportKind, external_id), `${kind}:${external_id}`);
    if (kind === 'user')
      alias.set(world.id('service_member', external_id), `service_member:${external_id}`);
  }
  alias.set(world.id('service_member', 'linear:author'), 'service_member:linear:author');
  // The runs, in the order they were made, and the person who started them.
  const runs = await orm.execute<{ id: string; started_by: string }>(
    sql`select id, started_by from import_run where workspace_id = ${w}::uuid order by created_at, id`,
  );
  runs.rows.forEach((r, i) => {
    alias.set(r.id, `run:${i}`);
    if (!alias.has(r.started_by)) alias.set(r.started_by, 'starter');
  });
  const files = await orm.execute<{
    id: string;
    owner_type: string;
    owner_id: string;
    source_key: string;
  }>(
    sql`select id, owner_type, owner_id, source_key from embedded_file where workspace_id = ${w}::uuid`,
  );
  for (const f of files.rows)
    alias.set(f.id, `file:${f.owner_type}:${alias.get(f.owner_id) ?? f.owner_id}:${f.source_key}`);

  // A fingerprint in a base hashes values that hold ids of this world, so two worlds never agree on its text. What
  // matters is whether it still says what the row holds: that is written as `=`, anything else stays as it is.
  const consistent = new Map<string, Set<string>>();
  const refs = await orm.execute<{
    subject_type: string;
    subject_id: string;
    base: Record<string, unknown> | null;
  }>(sql`select subject_type, subject_id, base from external_ref where workspace_id = ${w}::uuid`);
  const byType = new Map<string, string[]>();
  for (const r of refs.rows)
    byType.set(r.subject_type, [...(byType.get(r.subject_type) ?? []), r.subject_id]);
  const memberIds = byType.get('member') ?? [];
  if (memberIds.length > 0) {
    const rows = await orm.execute<{ id: string; name: string; email: string }>(
      sql`select id, name, email from member where workspace_id = ${w}::uuid`,
    );
    const byId = new Map(rows.rows.map((m) => [m.id, m]));
    for (const r of refs.rows.filter((x) => x.subject_type === 'member')) {
      const m = byId.get(r.subject_id);
      const ok = new Set<string>();
      for (const key of ['name', 'email'] as const)
        if (m && r.base?.[key] === fingerprint(m[key])) ok.add(key);
      consistent.set(r.subject_id, ok);
    }
  }
  for (const [type, ids] of byType) {
    if (!(IMPORT_KINDS as readonly string[]).includes(type) || type === 'user') continue;
    for (let i = 0; i < ids.length; i += 500) {
      const here = await loadHere(orm, w, type as ImportKind, ids.slice(i, i + 500));
      for (const r of refs.rows.filter((x) => x.subject_type === type)) {
        const row = here.get(r.subject_id);
        if (!row || !r.base) continue;
        const ok = new Set<string>();
        for (const [key, token] of Object.entries(r.base))
          if (
            typeof token === 'string' &&
            key in row.fields &&
            fingerprint(row.fields[key]) === token
          )
            ok.add(key);
        consistent.set(r.subject_id, ok);
      }
    }
  }
  const names = await orm.execute<{ tablename: string; has: boolean }>(sql`
    select t.tablename,
           exists (select 1 from information_schema.columns c
                    where c.table_schema = 'public' and c.table_name = t.tablename and c.column_name = 'workspace_id') as has
      from pg_tables t where t.schemaname = 'public' and t.tablename not like 'import\\_%' and t.tablename not like '\\_\\_%'
     order by 1`);
  const out: Record<string, string> = {};
  for (const { tablename, has } of names.rows) {
    if (!has || NOT_COMPARED.has(tablename)) continue;
    const drop = ["'ord'", "'seq'", "'recorded_at'", "'occurred_at'", "'ready_at'"];
    if (!SOURCE_TIMES.has(tablename)) drop.push("'created_at'", "'updated_at'");
    if (DRAWN_IDS.has(tablename)) drop.push("'id'");
    const rows = await orm.execute<{ t: string; own: string | null; sid: string | null }>(
      sql.raw(
        `select (to_jsonb(x) ${drop.map((d) => `- ${d}`).join(' ')})::text as t, ${
          DRAWN_IDS.has(tablename) ? 'null' : "to_jsonb(x) ->> 'id'"
        } as own, ${tablename === 'external_ref' ? "to_jsonb(x) ->> 'subject_id'" : 'null'} as sid from "${tablename}" x where x.workspace_id = '${w}'`,
      ),
    );
    const lines = rows.rows
      // A row of the fixture is not the import's: it is the same in every world, so only its place in other rows counts.
      .filter((r) => !(r.own && alias.get(r.own)?.startsWith('fx:')))
      .map((r) => {
        if (!r.sid) return r;
        const ok = consistent.get(r.sid);
        if (!ok) return r;
        const parsed = JSON.parse(r.t) as { base?: Record<string, unknown> };
        for (const key of ok) if (parsed.base) parsed.base[key] = '=';
        return { ...r, t: JSON.stringify(parsed) };
      })
      .map((r) =>
        r.t.replace(UUID_TEXT, (id) => {
          const known = alias.get(id);
          if (!known)
            throw new Error(`an id nobody can name in ${tablename}: ${r.t.slice(0, 300)}`);
          return known;
        }),
      )
      // The handle of a service member is made from its id.
      .map((t) => t.replace(/svc-[0-9a-f]{8}/g, 'svc-#'))
      // The order of a list of ids followed the ids; it follows what they stand for now.
      .map((t) => JSON.stringify(sortLists(JSON.parse(t))))
      // A symmetric relation is stored with the lower id first, and which end is lower depends on the world.
      .map((t) => (tablename === 'issue_relation' ? orderEnds(t) : t))
      .sort();
    if (tablename === 'event') {
      // Which team of a relation across two teams an object is counted under depends on the ids; the totals do not.
      let created = 0;
      let updated = 0;
      const shown = lines.map((t) => {
        const row = JSON.parse(t) as { data: { created?: number; updated?: number } };
        created += row.data.created ?? 0;
        updated += row.data.updated ?? 0;
        row.data.created = 0;
        row.data.updated = 0;
        return JSON.stringify(row);
      });
      out[tablename] = [...shown, JSON.stringify({ created, updated })].join('\n');
    } else out[tablename] = lines.join('\n');
  }
  return out;
}

function orderEnds(text: string): string {
  const row = JSON.parse(text) as Record<string, string>;
  if (row.type === 'related' && (row.issue_id as string) > (row.related_issue_id as string)) {
    [row.issue_id, row.related_issue_id] = [row.related_issue_id as string, row.issue_id as string];
    [row.team_id, row.related_team_id] = [row.related_team_id as string, row.team_id as string];
  }
  return JSON.stringify(row);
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
