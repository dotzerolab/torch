// Helpers for the tests of the runner, the service and the routes of an import: a master key made at run time, a connection
// with a sealed key, runs in any state, and phases that do what a test says.
import { randomBytes } from 'node:crypto';
import { importConnection, importRun } from '@torch/shared/db/schema';
import {
  IMPORT_PHASES,
  type ImportOptions,
  type ImportPhase,
  type ImportRunKind,
  type ImportRunStatus,
} from '@torch/shared/import-access';
import { eq } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { Phase } from '../import/phase.ts';
import { importKeyContext, sealSecret } from '../secrets/box.ts';
import type { SecretsConfig } from '../secrets/config.ts';
import type { WorkspaceFixture } from './fixtures.ts';

/** A master key and the limits, made now: no test holds a real key. */
export const testSecrets = (): SecretsConfig => ({
  key: new Uint8Array(randomBytes(32)),
  maxFileBytes: 1_000_000,
  maxTotalBytes: 10_000_000,
});

export const OPTIONS: ImportOptions = {
  teamIds: ['team-a'],
  privateTeamIds: [],
  emailOverrides: {},
  workspaceDocumentsTeamId: null,
  conflicts: 'keep_local',
  confirmExposure: false,
};

/** Phases that do nothing; a test replaces the ones it is about. */
export const idlePhases = (
  over: Partial<Record<ImportPhase, Phase>> = {},
): Record<ImportPhase, Phase> =>
  Object.fromEntries(IMPORT_PHASES.map((p) => [p, over[p] ?? (async () => {})])) as Record<
    ImportPhase,
    Phase
  >;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until<T>(
  read: () => Promise<T | false | null | undefined>,
  ms = 3_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await sleep(10);
  }
}

export type SeededRun = { connectionId: string; runId: string; key: string };

/**
 * An open connection of the workspace with a key sealed under `secrets`, and a run on it. The key is made up here and is
 * returned so a test can look for it where it must never be.
 */
export async function seedRun(
  orm: Orm,
  fixture: WorkspaceFixture,
  secrets: SecretsConfig,
  over: {
    kind?: ImportRunKind;
    status?: ImportRunStatus;
    phase?: ImportPhase;
    startedBy?: string;
    orgId?: string;
    options?: ImportOptions;
    expiresAt?: Date;
    sealed?: boolean;
    now?: Date;
  } = {},
): Promise<SeededRun> {
  if (!secrets.key) throw new Error('the test secrets hold no key');
  const workspaceId = fixture.workspaceId;
  const connectionId = crypto.randomUUID();
  const key = `fake_${randomBytes(18).toString('hex')}`;
  const now = over.now ?? new Date();
  await orm.insert(importConnection).values({
    id: connectionId,
    workspaceId,
    source: 'linear',
    orgId: over.orgId ?? 'org-1',
    orgName: 'Orchard',
    orgUrlKeys: ['orchard'],
    keyOwnerName: 'Ada Example',
    keyCiphertext:
      over.sealed === false
        ? null
        : sealSecret(secrets.key, 'import-key', importKeyContext(workspaceId, connectionId), key),
    createdBy: fixture.members.owner.id,
    createdAt: now,
    expiresAt: over.expiresAt ?? new Date(now.getTime() + 24 * 3_600_000),
  });
  const [run] = await orm
    .insert(importRun)
    .values({
      workspaceId,
      connectionId,
      kind: over.kind ?? 'dry_run',
      status: over.status ?? 'queued',
      phase: over.phase ?? 'fetch',
      options: over.options ?? OPTIONS,
      optionsHash: 'a'.repeat(64),
      startedBy: over.startedBy ?? fixture.members.owner.id,
      createdAt: now,
    })
    .returning({ id: importRun.id });
  if (!run) throw new Error('no run');
  return { connectionId, runId: run.id, key };
}

export const runOf = async (orm: Orm, id: string) => {
  const [row] = await orm.select().from(importRun).where(eq(importRun.id, id));
  if (!row) throw new Error('the run is gone');
  return row;
};

export const connectionOf = async (orm: Orm, id: string) => {
  const [row] = await orm.select().from(importConnection).where(eq(importConnection.id, id));
  if (!row) throw new Error('the connection is gone');
  return row;
};
