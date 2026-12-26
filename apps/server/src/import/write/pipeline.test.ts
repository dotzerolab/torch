// A whole import through the real runner: the six steps in order against the stand-in of the source, a second run of the
// same objects, and a third after a change here and one there. What must hold at the end of each: the teams are published,
// nobody was mailed or notified, the key is gone, and a text too long for its place has its file, whose name is the hash of
// the text the file step composes again after publishing (a hash that no longer matched would lose the rest silently).
import { createHash } from 'node:crypto';
import {
  emailOutbox,
  embeddedFile,
  event,
  externalRef,
  importConnection,
  importItem,
  importRun,
  issue,
  member,
  notification,
  team,
} from '@torch/shared/db/schema';
import type { ImportOptions } from '@torch/shared/import-access';
import { and, eq, like, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { createIssue } from '../../issues/create-issue.ts';
import { makeSelfSignedCertificate } from '../../oauth/test-tls.ts';
import { importKeyContext, sealSecret } from '../../secrets/box.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { testSecrets } from '../../test/import-runs.ts';
import { actorOf } from '../../test/issue-helpers.ts';
import { smallWorld } from '../../test/linear/fixtures.ts';
import { type FakeLinear, startFakeLinear } from '../../test/linear/server.ts';
import { ALL_TEAMS, writeFingerprint } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import type { ImportHttp } from '../phase.ts';
import { createImportPhases } from '../phases.ts';
import { createImportRunner } from '../runs/runner.ts';
import { createImportService } from '../runs/service.ts';

const databaseUrl = process.env.DATABASE_URL;
const HOST = 'uploads.linear.app';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

describe.skipIf(!databaseUrl)('a whole import through the runner (Postgres)', () => {
  const database = useSharedDatabase();
  const secrets = testSecrets();
  const { key, cert } = makeSelfSignedCertificate([HOST]);
  let fake: FakeLinear;
  let http: ImportHttp;

  beforeAll(async () => {
    fake = await startFakeLinear(smallWorld(), {}, { filesTls: { key, cert }, filesHost: HOST });
    http = {
      apiUrl: fake.url,
      fileHosts: [HOST],
      localTest: {
        ca: cert,
        lookup: (_host, _options, callback) =>
          callback(null, [{ address: '127.0.0.1', family: 4 }]),
        port: fake.filesPort,
        hosts: [HOST],
      },
    };
  });
  afterAll(async () => {
    await fake.stop();
  });

  it('teams published, nothing sent, the key gone, a cut text with its file, in the first run, the second and the third', async () => {
    const db = database();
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
      teamIds: ALL_TEAMS,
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
    // ---- the first import
    const first = await importOnce();
    await afterRun(first);
    const teams = await orm
      .select({ id: team.id, key: team.key, movingFrom: team.movingFrom })
      .from(team)
      .where(and(eq(team.workspaceId, w), eq(team.movingFrom, 'linear')));
    expect(teams.map((t) => t.key).sort()).toEqual(['ENG', 'LAB', 'OLD', 'OPS']);
    const marks = await orm
      .select({ base: externalRef.base })
      .from(externalRef)
      .where(and(eq(externalRef.workspaceId, w), eq(externalRef.subjectType, 'team')));
    expect(marks.every((m) => m.base && !('unpublished' in m.base))).toBe(true);
    expect(told.length).toBeGreaterThan(0);
    expect(await sent()).toEqual({ mails: 0, notifications: 0, eventTypes: ['import.completed'] });
    const firstFiles = await cutText();
    expect(firstFiles[0]?.fileName).toBeTruthy();

    // ---- the second: the same objects, nothing changed at either end
    const before = await writeFingerprint(orm);
    const second = await importOnce();
    await afterRun(second);
    const after = await writeFingerprint(orm);
    expect(Object.keys(after).filter((t) => after[t] !== before[t])).toEqual([]);
    expect(await sent()).toEqual({ mails: 0, notifications: 0, eventTypes: ['import.completed'] });
    expect((await cutText()).map((r) => r.id)).toEqual(firstFiles.map((r) => r.id));

    // ---- the third: a title changed here, a title and the long comment changed there
    const here = await orm
      .select({ id: issue.id })
      .from(issue)
      .where(and(eq(issue.workspaceId, w), eq(issue.title, 'Outline the harvest board')));
    await orm
      .update(issue)
      .set({ title: 'Retitled here' })
      .where(eq(issue.id, here[0]?.id as string));
    const longComment = fake.world.comments.find((c) => c.id === 'cmt-long');
    if (!longComment) throw new Error('no long comment in the world');
    longComment.body = `${'new '.repeat(7_000)}`;
    const there = fake.world.issues.find((i) => i.title === 'Cache the picking list');
    if (!there) throw new Error('no such issue in the world');
    there.title = 'Retitled there';
    const third = await importOnce();
    await afterRun(third);
    expect(await sent()).toEqual({ mails: 0, notifications: 0, eventTypes: ['import.completed'] });
    const [kept] = await orm
      .select({ t: issue.title })
      .from(issue)
      .where(eq(issue.id, here[0]?.id as string));
    expect(kept?.t).toBe('Retitled here');
    const [taken] = await orm
      .select({ t: issue.title })
      .from(issue)
      .where(and(eq(issue.workspaceId, w), eq(issue.title, 'Retitled there')));
    expect(taken).toBeDefined();
    // The text that was cut changed: its new file is there, with the hash of the text now, and the old one is gone.
    const thirdFiles = await cutText();
    expect(thirdFiles.map((r) => r.sourceKey)).not.toEqual(firstFiles.map((r) => r.sourceKey));
    const stored = new TextDecoder().decode(
      await storage.readStart(thirdFiles[0]?.storageKey as string, 1_000_000),
    );
    expect(stored).toContain('new '.repeat(1_000));

    // ---- the end of the move: a team the writer made is finished like any other
    const service = createImportService({ orm, secrets, accessBus: undefined, http });
    const owner = await actorOf(db, fixture, 'owner');
    const eng = teams.find((t) => t.key === 'ENG') as (typeof teams)[number];
    const finished = await service.finishMove(owner, { teamIds: [eng.id] });
    expect(finished.ok).toBe(true);
    const created = await createIssue(orm, owner, { teamId: eng.id, title: 'After the move' });
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.body.issue.number).toBe(23);
  }, 600_000);
});
