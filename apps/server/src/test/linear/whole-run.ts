// A whole import as a person starts it: the real runner and the six real steps, against the stand-in of the source and a
// storage in memory. For tests that ask what is there when a run has ended.
import { createHash } from 'node:crypto';
import {
  emailOutbox,
  embeddedFile,
  event,
  importConnection,
  importItem,
  importRun,
  member,
  notification,
  team,
} from '@torch/shared/db/schema';
import type { ImportOptions } from '@torch/shared/import-access';
import { and, eq, like, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import type { Db } from '../../db.ts';
import { createFakeStorage } from '../../files/fake-storage.ts';
import type { ImportHttp } from '../../import/phase.ts';
import { createImportPhases } from '../../import/phases.ts';
import { createImportRunner } from '../../import/runs/runner.ts';
import { makeSelfSignedCertificate } from '../../oauth/test-tls.ts';
import { importKeyContext, sealSecret } from '../../secrets/box.ts';
import { createWorkspaceFixture } from '../fixtures.ts';
import { testSecrets } from '../import-runs.ts';
import { smallWorld } from './fixtures.ts';
import { type FakeLinear, startFakeLinear } from './server.ts';

const HOST = 'uploads.linear.app';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export type WholeSource = {
  fake: FakeLinear;
  http: ImportHttp;
  secrets: ReturnType<typeof testSecrets>;
};

/** The stand-in with the invented small world, files included. Stop it with `fake.stop()`. */
export async function startWholeSource(): Promise<WholeSource> {
  const { key, cert } = makeSelfSignedCertificate([HOST]);
  const fake = await startFakeLinear(
    smallWorld(),
    {},
    { filesTls: { key, cert }, filesHost: HOST },
  );
  return { fake, http: fake.http, secrets: testSecrets() };
}

/** A workspace with a connection, ready to import these teams as often as the test likes. */
export async function wholeImport(
  db: Db,
  { fake, http, secrets }: WholeSource,
  teamIds: readonly string[],
) {
  const { orm } = db;
  const fixture = await createWorkspaceFixture(orm);
  const w = fixture.workspaceId;
  // Room for the invented world: the fixture's own teams and people get out of its way.
  await orm.update(team).set({ key: sql`'X' || key` }).where(eq(team.workspaceId, w));
  await orm
    .update(member)
    .set({ activatedAt: new Date('2025-01-01T00:00:00Z') })
    .where(eq(member.workspaceId, w));
  await orm
    .update(member)
    .set({ email: 'existing.member@example.test' })
    .where(eq(member.id, fixture.members.member.id));

  const [connection] = await orm
    .insert(importConnection)
    .values({
      workspaceId: w,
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
  const giveKey = () =>
    orm
      .update(importConnection)
      .set({
        keyCiphertext: sealSecret(
          secrets.key as Uint8Array,
          'import-key',
          importKeyContext(w, connection.id),
          fake.keys.owner,
        ),
      })
      .where(eq(importConnection.id, connection.id));

  const storage = createFakeStorage();
  const told: unknown[] = [];
  const runner = createImportRunner({
    orm,
    secrets,
    http,
    storage,
    accessBus: { accessChanged: (...args: unknown[]) => void told.push(args) } as never,
    phases: createImportPhases({
      limits: { maxFileBytes: 10 * 1024 * 1024, maxTotalBytes: 1e9 },
    }),
    renewEveryMs: 200,
    retryAfterMs: 0,
    stopWaitMs: 2_000,
  });

  const options: ImportOptions = {
    teamIds: [...teamIds],
    privateTeamIds: [],
    emailOverrides: {},
    workspaceDocumentsTeamId: null,
    conflicts: 'keep_local',
    confirmExposure: true,
  };
  /** A run of the given kind, worked to its end by the real runner. */
  const go = async (kind: 'dry_run' | 'import', dryRunId?: string) => {
    await giveKey();
    const [created] = await orm
      .insert(importRun)
      .values({
        workspaceId: w,
        connectionId: connection.id,
        kind,
        options,
        optionsHash: 'a'.repeat(64),
        startedBy: fixture.members.owner.id,
        dryRunId: dryRunId ?? null,
      })
      .returning();
    if (!created) throw new Error('no run');
    for (let i = 0; i < 20; i++) {
      await runner.pass();
      const [row] = await orm.select().from(importRun).where(eq(importRun.id, created.id));
      if (row && (row.status === 'done' || row.status === 'failed')) {
        expect({ status: row.status, code: row.errorCode, phase: row.phase }).toEqual({
          status: 'done',
          code: null,
          phase: expect.anything(),
        });
        return created.id;
      }
    }
    throw new Error('the run did not end');
  };
  const importOnce = async () => {
    const dry = await go('dry_run');
    return go('import', dry);
  };

  const sent = async () => ({
    mails: (await orm.select().from(emailOutbox).where(eq(emailOutbox.workspaceId, w))).length,
    notifications: (await orm.select().from(notification).where(eq(notification.workspaceId, w)))
      .length,
    eventTypes: [
      ...new Set(
        (await orm.select({ t: event.type }).from(event).where(eq(event.workspaceId, w))).map(
          (r) => r.t,
        ),
      ),
    ].sort(),
  });
  const afterRun = async (runId: string) => {
    const [conn] = await orm
      .select()
      .from(importConnection)
      .where(eq(importConnection.id, connection.id));
    // The key is gone and the connection stays as the runner leaves it; the copy of the source is gone.
    expect(conn?.keyCiphertext).toBeNull();
    expect(conn?.endedAt).toBeNull();
    const staged = await orm
      .select({ n: sql<number>`count(*)::int` })
      .from(importItem)
      .where(eq(importItem.runId, runId));
    expect(staged[0]?.n).toBe(0);
  };
  /** The cut text of the long issue: its row, the stored bytes, and that the name is the hash of what they hold. */
  const cutText = async () => {
    const rows = await orm
      .select()
      .from(embeddedFile)
      .where(and(eq(embeddedFile.workspaceId, w), like(embeddedFile.sourceKey, 'text:%')));
    const ofIssues = rows.filter((r) => r.ownerType === 'issue');
    expect(ofIssues.length).toBeGreaterThanOrEqual(1);
    for (const row of ofIssues) {
      expect(row.status, row.sourceKey).toBe('ready');
      const stored = await storage.readStart(row.storageKey as string, 1_000_000);
      const text = new TextDecoder().decode(stored);
      expect(`text:${hash(text)}`).toBe(row.sourceKey);
    }
    return ofIssues;
  };

  return { orm, w, fixture, storage, told, importOnce, sent, afterRun, cutText };
}
