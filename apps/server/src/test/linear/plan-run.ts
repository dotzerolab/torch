// Runs of the planning step in tests: a workspace made ready for the invented world, a second run on a copy of the
// staged objects, and a context for any run row.
import { importNote, importRun, member, team } from '@torch/shared/db/schema';
import type { ImportNote, ImportOptions, ImportProgress } from '@torch/shared/import-access';
import { eq, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../../db.ts';
import type { PhaseContext } from '../../import/phase.ts';
import { NOW } from './map-world.ts';
import type { Staged } from './staged.ts';

let fileHosts: string[] = [];
/** The hosts the stand-in of the source serves files from, for the contexts made after this call. */
export function useFileHosts(hosts: readonly string[]): void {
  fileHosts = [...hosts];
}

/** The fixture workspace has teams called ENG and OPS and members who never signed in: make room for the invented world. */
export async function prepareWorkspace(orm: Orm, staged: Staged): Promise<void> {
  const w = staged.run.fixture.workspaceId;
  await orm.update(team).set({ key: sql`'X' || key` }).where(eq(team.workspaceId, w));
  await orm
    .update(member)
    .set({ activatedAt: new Date('2025-01-01T00:00:00Z') })
    .where(eq(member.workspaceId, w));
  // The member of the fixture is the Mara of the invented world.
  await orm
    .update(member)
    .set({ email: 'existing.member@example.test' })
    .where(eq(member.id, staged.run.fixture.members.member.id));
}

export async function runRow(orm: Orm, id: string) {
  const [row] = await orm.select().from(importRun).where(eq(importRun.id, id));
  if (!row) throw new Error('no such run');
  return row;
}

/** A context for any run of the fixture workspace. */
export async function contextFor(
  orm: Orm,
  runId: string,
  options: ImportOptions,
  over: Partial<PhaseContext> = {},
): Promise<PhaseContext> {
  const row = await runRow(orm, runId);
  return {
    orm,
    run: row,
    options,
    http: { apiUrl: 'https://unused.invalid', fileHosts, localTest: {} },
    storage: undefined,
    accessBus: undefined,
    key: async () => {
      throw new Error('the planning step never asks for the key');
    },
    now: () => NOW,
    signal: new AbortController().signal,
    async save(position: Record<string, unknown>, progress: Partial<ImportProgress>, tx?: Tx) {
      await (tx ?? orm)
        .update(importRun)
        .set({
          position,
          progress: sql`${importRun.progress} || ${JSON.stringify(progress)}::jsonb`,
        })
        .where(eq(importRun.id, runId));
    },
    async note(notes: ImportNote[], tx?: Tx) {
      if (notes.length === 0) return;
      await (tx ?? orm).insert(importNote).values(
        notes.map((n) => ({
          workspaceId: row.workspaceId,
          runId,
          code: n.code,
          severity: n.severity,
          kind: n.kind,
          teamExternalId: n.teamExternalId,
          identifier: n.identifier,
          url: n.url,
          data: n.data,
        })),
      );
    },
    ...over,
  };
}

/** A new run on a copy of the objects another run staged, after that one is over. */
export async function copyRun(
  orm: Orm,
  from: string,
  kind: 'dry_run' | 'import',
  options: ImportOptions,
  dryRunId: string | null = null,
): Promise<string> {
  const source = await runRow(orm, from);
  await orm.update(importRun).set({ status: 'done' }).where(eq(importRun.id, from));
  const [created] = await orm
    .insert(importRun)
    .values({
      workspaceId: source.workspaceId,
      connectionId: source.connectionId,
      kind,
      options,
      optionsHash: 'b'.repeat(64),
      startedBy: source.startedBy,
      dryRunId,
    })
    .returning();
  if (!created) throw new Error('no run');
  await orm.execute(sql`
    insert into import_item (workspace_id, run_id, kind, external_id, team_external_id, parent_external_id, payload)
    select workspace_id, ${created.id}::uuid, kind, external_id, team_external_id, parent_external_id, payload
      from import_item where run_id = ${from}::uuid order by seq`);
  return created.id;
}
