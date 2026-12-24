// A `PhaseContext` for tests that run a phase against the stand-in and a real database: the run row is read again
// at every call, so what a phase saved is what the next call starts from, as after a restart of the server.
import { importConnection, importNote, importRun } from '@torch/shared/db/schema';
import type { ImportNote, ImportOptions, ImportProgress } from '@torch/shared/import-access';
import { eq, sql } from 'drizzle-orm';
import type { Db, Orm, Tx } from '../../db.ts';
import type { PhaseContext } from '../../import/phase.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../fixtures.ts';
import type { FakeLinear } from './server.ts';

export type TestRun = {
  fixture: WorkspaceFixture;
  runId: string;
  /** The context for the next call of a phase; reads the run again. */
  context(over?: Partial<PhaseContext>): Promise<PhaseContext>;
  /** What the phase saved. */
  state(): Promise<{ position: Record<string, unknown>; progress: Record<string, unknown> }>;
  notes(): Promise<(typeof importNote.$inferSelect)[]>;
};

export const allTeams = (fake: FakeLinear): string[] => fake.world.teams.map((t) => t.id);

export async function startTestRun(
  db: Db,
  fake: FakeLinear,
  options: Partial<ImportOptions> = {},
  key: string = fake.keys.owner,
): Promise<TestRun> {
  const fixture = await createWorkspaceFixture(db.orm);
  const [connection] = await db.orm
    .insert(importConnection)
    .values({
      workspaceId: fixture.workspaceId,
      source: 'linear',
      orgId: fake.world.organization.id,
      orgName: fake.world.organization.name,
      orgUrlKeys: [fake.world.organization.urlKey],
      keyOwnerName: 'Example Person',
      createdBy: fixture.members.owner.id,
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .returning();
  if (!connection) throw new Error('no connection');
  const full: ImportOptions = {
    teamIds: allTeams(fake),
    privateTeamIds: [],
    emailOverrides: {},
    workspaceDocumentsTeamId: null,
    conflicts: 'keep_local',
    confirmExposure: false,
    ...options,
  };
  const [run] = await db.orm
    .insert(importRun)
    .values({
      workspaceId: fixture.workspaceId,
      connectionId: connection.id,
      kind: 'dry_run',
      options: full,
      optionsHash: 'a'.repeat(64),
      startedBy: fixture.members.owner.id,
    })
    .returning();
  if (!run) throw new Error('no run');

  const orm: Orm = db.orm;
  return {
    fixture,
    runId: run.id,
    async context(over = {}) {
      const [row] = await orm.select().from(importRun).where(eq(importRun.id, run.id));
      if (!row) throw new Error('the run is gone');
      return {
        orm,
        run: row,
        options: full,
        http: fake.http,
        storage: undefined,
        accessBus: undefined,
        key: async () => key,
        now: () => new Date(),
        signal: new AbortController().signal,
        async save(position: Record<string, unknown>, progress: Partial<ImportProgress>, tx?: Tx) {
          const target = tx ?? orm;
          await target
            .update(importRun)
            .set({
              position,
              progress: sql`${importRun.progress} || ${JSON.stringify(progress)}::jsonb`,
            })
            .where(eq(importRun.id, run.id));
        },
        async note(notes: ImportNote[], tx?: Tx) {
          if (notes.length === 0) return;
          await (tx ?? orm).insert(importNote).values(
            notes.map((n) => ({
              workspaceId: fixture.workspaceId,
              runId: run.id,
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
    },
    async state() {
      const [row] = await orm.select().from(importRun).where(eq(importRun.id, run.id));
      return { position: row?.position ?? {}, progress: row?.progress ?? {} };
    },
    notes: () => orm.select().from(importNote).where(eq(importNote.runId, run.id)),
  };
}
