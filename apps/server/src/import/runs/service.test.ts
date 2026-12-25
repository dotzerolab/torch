import {
  auditLog,
  cycle,
  importConnection,
  importItem,
  importNote,
  importRun,
  issue,
  member,
  team,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import type { ImportNote, ImportOptions } from '@torch/shared/import-access';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tickCycles } from '../../cycles/tick.ts';
import type { Db } from '../../db.ts';
import { createIssue } from '../../issues/create-issue.ts';
import { actorOf as loadedActor, recordingBus } from '../../test/admin-helpers.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../../test/fixtures.ts';
import { connectionOf, OPTIONS, runOf, testSecrets } from '../../test/import-runs.ts';
import { actorOf, freshTeam, makeIssue } from '../../test/issue-helpers.ts';
import { smallWorld } from '../../test/linear/fixtures.ts';
import { type FakeLinear, startFakeLinear } from '../../test/linear/server.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { importedId } from '../ids.ts';
import { optionsHash } from './options-hash.ts';
import { createImportService, type ImportServiceDeps } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[import/runs/service.test] SKIPPED: DATABASE_URL is not set.');
}

const HOUR = 3_600_000;
const SECRET_TITLE = 'Secret roadmap of the private team';

describe.skipIf(!databaseUrl)('the import service', () => {
  const getDb = useSharedDatabase();
  const secrets = testSecrets();
  let fake: FakeLinear;
  beforeAll(async () => {
    fake = await startFakeLinear(smallWorld());
  });
  afterAll(async () => {
    await fake.stop();
  });
  // One workspace has at most one run in flight, but the tests share a database: nothing here is picked up by anyone.
  beforeEach(() => {
    fake.requests.length = 0;
  });

  const clock = { current: new Date() };
  const now = () => new Date(clock.current);

  async function world(over: Partial<ImportServiceDeps> = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const bus = recordingBus();
    const service = createImportService({
      orm: db.orm,
      secrets,
      http: fake.http,
      accessBus: bus,
      now,
      tlsChecksOff: () => false,
      ...over,
    });
    const as = (who: keyof WorkspaceFixture['members']) =>
      loadedActor(db, f.workspaceId, f.members[who].id);
    return { db, f, service, bus, as };
  }

  const ok = <T>(result: { ok: boolean; value?: T; code?: string; status?: number }): T => {
    if (!result.ok) throw new Error(`expected success, got ${result.code} (${result.status})`);
    return result.value as T;
  };
  const refusal = (code: string, status: number) => ({ ok: false, code, status });

  async function connected(over: Partial<ImportServiceDeps> = {}) {
    const w = await world(over);
    const admin = await w.as('admin');
    const answer = ok(await w.service.connect(admin, { apiKey: fake.keys.owner }));
    return { ...w, admin, owner: await w.as('owner'), connectionId: answer.connection.id, answer };
  }

  /** A dry run that finished: what an import follows. */
  async function finishedDryRun(
    w: { db: Db; f: WorkspaceFixture; connectionId: string },
    over: {
      options?: ImportOptions;
      finishedAt?: Date;
      notes?: Partial<ImportNote>[];
      status?: 'done' | 'failed';
      summary?: Record<string, unknown> | null;
    } = {},
  ) {
    const options = over.options ?? OPTIONS;
    const [run] = await w.db.orm
      .insert(importRun)
      .values({
        workspaceId: w.f.workspaceId,
        connectionId: w.connectionId,
        kind: 'dry_run',
        status: over.status ?? 'done',
        phase: 'plan',
        options,
        optionsHash: optionsHash(options),
        startedBy: w.f.members.admin.id,
        finishedAt: over.finishedAt ?? now(),
        summary: over.summary ?? null,
      })
      .returning();
    if (!run) throw new Error('no run');
    for (const note of over.notes ?? []) {
      await w.db.orm.insert(importNote).values({
        workspaceId: w.f.workspaceId,
        runId: run.id,
        code: note.code ?? 'conflict',
        severity: note.severity ?? 'warning',
        kind: note.kind ?? null,
        teamExternalId: note.teamExternalId ?? null,
        identifier: note.identifier ?? null,
        url: note.url ?? null,
        data: note.data ?? {},
      });
    }
    return run;
  }

  describe('without SECRETS_KEY', () => {
    it('is off: the state says so and everything else is 404', async () => {
      const w = await world({ secrets: { ...secrets, key: null } });
      const admin = await w.as('admin');
      expect(await w.service.getState(admin)).toEqual({ ok: true, value: { enabled: false } });
      expect(await w.service.connect(admin, { apiKey: fake.keys.owner })).toEqual(
        refusal('not_found', 404),
      );
      expect(await w.service.startRun(admin, { kind: 'dry_run', options: OPTIONS })).toEqual(
        refusal('not_found', 404),
      );
      expect(await w.service.cancelRun(admin, crypto.randomUUID())).toEqual(
        refusal('not_found', 404),
      );
      expect(await w.service.finishMove(admin, { teamIds: [crypto.randomUUID()] })).toEqual(
        refusal('not_found', 404),
      );
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe('who may', () => {
    it('owners and administrators; a member or a guest is refused, and so is an owner demoted since the request began', async () => {
      const w = await world();
      for (const who of ['member', 'guest'] as const) {
        const actor = await w.as(who);
        expect(await w.service.getState(actor), who).toEqual(refusal('forbidden', 403));
        expect(await w.service.connect(actor, { apiKey: fake.keys.owner }), who).toEqual(
          refusal('forbidden', 403),
        );
      }
      expect(fake.requests).toHaveLength(0);
      const stale = await w.as('admin');
      await w.db.orm
        .update(member)
        .set({ role: 'member' })
        .where(eq(member.id, w.f.members.admin.id));
      expect(await w.service.getState(stale)).toEqual(refusal('forbidden', 403));
      expect(await w.service.startRun(stale, { kind: 'dry_run', options: OPTIONS })).toEqual(
        refusal('forbidden', 403),
      );
    });
  });

  describe('connect', () => {
    it('checks the key, seals it under the new connection and answers with the organization and the teams, never the key', async () => {
      const w = await world();
      const admin = await w.as('admin');
      const answer = ok(await w.service.connect(admin, { apiKey: fake.keys.owner }));
      expect(answer.connection).toMatchObject({
        orgName: fake.world.organization.name,
        keyPresent: true,
        mine: true,
      });
      expect(answer.teams.map((t) => t.key).sort()).toEqual(
        fake.world.teams.map((t) => t.key as string).sort(),
      );
      expect(JSON.stringify(answer)).not.toContain(fake.keys.owner);

      const row = await connectionOf(w.db.orm, answer.connection.id);
      expect(row.keyCiphertext).toMatch(/^v1\./);
      expect(JSON.stringify(row)).not.toContain(fake.keys.owner);
      expect(row.expiresAt.getTime()).toBe(clock.current.getTime() + 24 * HOUR);
      const audit = await w.db.orm
        .select()
        .from(auditLog)
        .where(eq(auditLog.workspaceId, w.f.workspaceId));
      expect(audit.map((a) => a.action)).toEqual(['import.connected']);
      expect(JSON.stringify(audit)).not.toContain(fake.keys.owner);
      expect(audit[0]?.metadata).toEqual({ teams: fake.world.teams.length, resumed: false });
    });

    it('connecting twice ends the first connection and its key', async () => {
      const w = await world();
      const admin = await w.as('admin');
      const first = ok(await w.service.connect(admin, { apiKey: fake.keys.owner }));
      const second = ok(await w.service.connect(admin, { apiKey: fake.keys.owner }));
      expect(second.connection.id).not.toBe(first.connection.id);
      const old = await connectionOf(w.db.orm, first.connection.id);
      expect(old.endedAt).toBeInstanceOf(Date);
      expect(old.keyCiphertext).toBeNull();
      expect((await connectionOf(w.db.orm, second.connection.id)).keyCiphertext).not.toBeNull();
      const open = await w.db.orm
        .select()
        .from(importConnection)
        .where(
          and(
            eq(importConnection.workspaceId, w.f.workspaceId),
            sql`${importConnection.endedAt} is null`,
          ),
        );
      expect(open).toHaveLength(1);
    });

    it('two connects at the same moment leave one open connection', async () => {
      const w = await world();
      const admin = await w.as('admin');
      const both = await Promise.all([
        w.service.connect(admin, { apiKey: fake.keys.owner }),
        w.service.connect(admin, { apiKey: fake.keys.owner }),
      ]);
      expect(both.every((r) => r.ok)).toBe(true);
      const open = await w.db.orm
        .select()
        .from(importConnection)
        .where(
          and(
            eq(importConnection.workspaceId, w.f.workspaceId),
            sql`${importConnection.endedAt} is null`,
          ),
        );
      expect(open).toHaveLength(1);
      expect(open[0]?.keyCiphertext).not.toBeNull();
    });

    it('a key the source refuses stores nothing and says unauthorized; a busy or silent source is passed on', async () => {
      const w = await world();
      const admin = await w.as('admin');
      expect(await w.service.connect(admin, { apiKey: `fake_${'0'.repeat(40)}` })).toEqual(
        refusal('unauthorized', 422),
      );
      expect(
        await w.db.orm
          .select()
          .from(importConnection)
          .where(eq(importConnection.workspaceId, w.f.workspaceId)),
      ).toEqual([]);

      const busy = await world({ inspect: async () => ({ ok: false, code: 'busy' }) });
      expect(
        await busy.service.connect(await busy.as('admin'), { apiKey: fake.keys.owner }),
      ).toEqual(refusal('busy', 503));
      const silent = await world({ inspect: async () => ({ ok: false, code: 'unreachable' }) });
      expect(
        await silent.service.connect(await silent.as('admin'), { apiKey: fake.keys.owner }),
      ).toEqual(refusal('unreachable', 502));
      const throwing = await world({
        inspect: async () => {
          throw new Error(`boom ${fake.keys.owner}`);
        },
      });
      expect(
        await throwing.service.connect(await throwing.as('admin'), { apiKey: fake.keys.owner }),
      ).toEqual(refusal('unreachable', 502));
    });

    it('is refused while certificate checks are off, before any request is made, and says why', async () => {
      const w = await world({ tlsChecksOff: () => true });
      const admin = await w.as('admin');
      expect(await w.service.connect(admin, { apiKey: fake.keys.owner })).toEqual(
        refusal('tls_checks_off', 503),
      );
      expect(await w.service.startRun(admin, { kind: 'dry_run', options: OPTIONS })).toEqual(
        refusal('tls_checks_off', 503),
      );
      expect(fake.requests).toHaveLength(0);
      const state = ok(await w.service.getState(admin));
      expect(state).toMatchObject({ enabled: true, tlsChecksOff: true });
    });

    it('while a run is in flight only a run that waits for its key takes a new one, and only of the same organization', async () => {
      const w = await connected();
      const run = ok(await w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS })).run;
      // Queued or running: refused.
      expect(await w.service.connect(w.admin, { apiKey: fake.keys.owner })).toEqual(
        refusal('run_active', 409),
      );
      await w.db.orm.update(importRun).set({ status: 'running' }).where(eq(importRun.id, run.id));
      expect(await w.service.connect(w.admin, { apiKey: fake.keys.owner })).toEqual(
        refusal('run_active', 409),
      );
      // Paused to retry by itself: refused too.
      await w.db.orm
        .update(importRun)
        .set({ status: 'paused', errorCode: 'retry' })
        .where(eq(importRun.id, run.id));
      expect(await w.service.connect(w.admin, { apiKey: fake.keys.owner })).toEqual(
        refusal('run_active', 409),
      );

      // Waiting for a key, and the key is of another organization: the run does not resume, and nothing changes.
      await w.db.orm
        .update(importRun)
        .set({ status: 'paused', errorCode: 'unauthorized' })
        .where(eq(importRun.id, run.id));
      const other = { ...fake.world.organization, id: 'org-other' };
      const foreign = createImportService({
        orm: w.db.orm,
        secrets,
        http: fake.http,
        now,
        tlsChecksOff: () => false,
        inspect: async () => ({
          ok: true,
          org: { id: other.id, name: other.name, urlKeys: [other.urlKey] },
          owner: { name: 'X', email: 'x@example.test', admin: false },
          teams: [],
        }),
      });
      const before = await runOf(w.db.orm, run.id);
      expect(await foreign.connect(w.admin, { apiKey: fake.keys.owner })).toEqual(
        refusal('wrong_workspace', 409),
      );
      expect(await runOf(w.db.orm, run.id)).toEqual(before);
      expect((await connectionOf(w.db.orm, w.connectionId)).keyCiphertext).not.toBeNull();

      // The same organization: a new connection, the old one ended, the run queued again on the new one.
      const again = ok(await w.service.connect(w.admin, { apiKey: fake.keys.owner }));
      const resumed = await runOf(w.db.orm, run.id);
      expect(resumed).toMatchObject({
        status: 'queued',
        errorCode: null,
        connectionId: again.connection.id,
      });
      expect((await connectionOf(w.db.orm, w.connectionId)).endedAt).toBeInstanceOf(Date);
    });
  });

  describe('starting a run', () => {
    it('a dry run is queued on the connection, with its options and a hash of them, and one audit row', async () => {
      const w = await connected();
      const { run } = ok(await w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS }));
      expect(run).toMatchObject({
        kind: 'dry_run',
        status: 'queued',
        phase: 'fetch',
        errorCode: null,
        mine: true,
        dryRunId: null,
      });
      const row = await runOf(w.db.orm, run.id);
      expect(row).toMatchObject({
        connectionId: w.connectionId,
        startedBy: w.f.members.admin.id,
        optionsHash: optionsHash(OPTIONS),
      });
      const audit = await w.db.orm
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.workspaceId, w.f.workspaceId),
            eq(auditLog.action, 'import.dry_run_started'),
          ),
        );
      expect(audit).toHaveLength(1);
      expect(audit[0]?.metadata).toEqual({ teams: 1, privateTeams: 0, overrides: 0 });
    });

    it('needs a key: none typed, or its day over', async () => {
      const w = await world();
      const admin = await w.as('admin');
      expect(await w.service.startRun(admin, { kind: 'dry_run', options: OPTIONS })).toEqual(
        refusal('key_needed', 409),
      );
      ok(await w.service.connect(admin, { apiKey: fake.keys.owner }));
      clock.current = new Date(clock.current.getTime() + 25 * HOUR);
      try {
        expect(await w.service.startRun(admin, { kind: 'dry_run', options: OPTIONS })).toEqual(
          refusal('key_needed', 409),
        );
      } finally {
        clock.current = new Date();
      }
    });

    it('one active run per workspace, also with two requests at the same moment', async () => {
      const w = await connected();
      const both = await Promise.all([
        w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS }),
        w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS }),
        w.service.startRun(w.owner, { kind: 'dry_run', options: OPTIONS }),
      ]);
      expect(both.filter((r) => r.ok)).toHaveLength(1);
      expect(both.filter((r) => !r.ok)).toEqual([
        refusal('run_active', 409),
        refusal('run_active', 409),
      ]);
      const rows = await w.db.orm
        .select()
        .from(importRun)
        .where(eq(importRun.workspaceId, w.f.workspaceId));
      expect(rows).toHaveLength(1);
    });
  });

  describe('an import follows a dry run', () => {
    const IMPORT = { kind: 'import' as const, options: OPTIONS };

    it('dry run, change of an option, import: 409; a change of how conflicts go or of the exposure tick is not a change', async () => {
      const w = await connected();
      const dry = await finishedDryRun(w);
      const start = (options: ImportOptions, dryRunId: string | null = dry.id) =>
        w.service.startRun(w.admin, { kind: 'import', options, dryRunId: dryRunId ?? undefined });
      expect(await start({ ...OPTIONS, teamIds: ['team-a', 'team-b'] })).toEqual(
        refusal('dry_run_needed', 409),
      );
      expect(await start({ ...OPTIONS, privateTeamIds: ['team-a'] })).toEqual(
        refusal('dry_run_needed', 409),
      );
      expect(await start({ ...OPTIONS, emailOverrides: { u1: 'a@example.test' } })).toEqual(
        refusal('dry_run_needed', 409),
      );
      expect(await start({ ...OPTIONS, workspaceDocumentsTeamId: 'team-a' })).toEqual(
        refusal('dry_run_needed', 409),
      );
      expect(await start(OPTIONS, null)).toEqual(refusal('dry_run_needed', 409));
      const answer = ok(
        await start({ ...OPTIONS, conflicts: 'take_source', confirmExposure: true }),
      );
      expect(answer.run).toMatchObject({ kind: 'import', status: 'queued', dryRunId: dry.id });
      const audit = await w.db.orm
        .select()
        .from(auditLog)
        .where(
          and(eq(auditLog.workspaceId, w.f.workspaceId), eq(auditLog.action, 'import.started')),
        );
      expect(audit).toHaveLength(1);
    });

    it('the order of the teams is not a change', async () => {
      const w = await connected();
      const two = { ...OPTIONS, teamIds: ['team-a', 'team-b'] };
      const dry = await finishedDryRun(w, { options: two });
      ok(
        await w.service.startRun(w.admin, {
          ...IMPORT,
          options: { ...two, teamIds: ['team-b', 'team-a'] },
          dryRunId: dry.id,
        }),
      );
    });

    it('wants a dry run that is finished, of this connection, of this workspace and under a day old', async () => {
      const w = await connected();
      const start = (dryRunId: string) => w.service.startRun(w.admin, { ...IMPORT, dryRunId });
      expect(await start((await finishedDryRun(w, { status: 'failed' })).id)).toEqual(
        refusal('dry_run_needed', 409),
      );
      expect(
        await start(
          (await finishedDryRun(w, { finishedAt: new Date(clock.current.getTime() - 25 * HOUR) }))
            .id,
        ),
      ).toEqual(refusal('dry_run_needed', 409));
      expect(await start(crypto.randomUUID())).toEqual(refusal('dry_run_needed', 409));
      // Another workspace's dry run is as good as none.
      const other = await connected();
      const foreign = await finishedDryRun(other);
      expect(await start(foreign.id)).toEqual(refusal('dry_run_needed', 409));
      // The same connection typed again is another connection.
      const dry = await finishedDryRun(w);
      ok(await w.service.connect(w.admin, { apiKey: fake.keys.owner }));
      expect(await start(dry.id)).toEqual(refusal('dry_run_needed', 409));
    });

    it('is refused with a blocker in the report, but an exposure only needs to be confirmed', async () => {
      const w = await connected();
      const blocked = await finishedDryRun(w, {
        notes: [{ code: 'team_key_taken', severity: 'blocker' }],
      });
      expect(await w.service.startRun(w.admin, { ...IMPORT, dryRunId: blocked.id })).toEqual(
        refusal('dry_run_needed', 409),
      );

      const exposed = await finishedDryRun(w, {
        notes: [{ code: 'exposure', severity: 'blocker', data: { count: 2 } }],
      });
      expect(await w.service.startRun(w.admin, { ...IMPORT, dryRunId: exposed.id })).toEqual(
        refusal('dry_run_needed', 409),
      );
      const answer = ok(
        await w.service.startRun(w.admin, {
          ...IMPORT,
          options: { ...OPTIONS, confirmExposure: true },
          dryRunId: exposed.id,
        }),
      );
      expect(answer.run.status).toBe('queued');
    });

    it('an exposure that was only a warning still needs the import to say it is confirmed', async () => {
      const w = await connected();
      const dry = await finishedDryRun(w, {
        options: { ...OPTIONS, confirmExposure: true },
        notes: [{ code: 'exposure', severity: 'warning' }],
      });
      expect(await w.service.startRun(w.admin, { ...IMPORT, dryRunId: dry.id })).toEqual(
        refusal('dry_run_needed', 409),
      );
      ok(
        await w.service.startRun(w.admin, {
          ...IMPORT,
          options: { ...OPTIONS, confirmExposure: true },
          dryRunId: dry.id,
        }),
      );
    });
  });

  describe('canceling', () => {
    it('an import that is canceled loses its key and its copy; a dry run keeps its key for the day', async () => {
      for (const kind of ['import', 'dry_run'] as const) {
        const w = await connected();
        const dry = kind === 'import' ? await finishedDryRun(w) : null;
        const { run } = ok(
          await w.service.startRun(
            w.admin,
            kind === 'import'
              ? { kind, options: OPTIONS, dryRunId: dry?.id }
              : { kind, options: OPTIONS },
          ),
        );
        await w.db.orm.insert(importItem).values({
          workspaceId: w.f.workspaceId,
          runId: run.id,
          kind: 'team',
          externalId: 'x',
          payload: {},
        });
        const canceled = ok(await w.service.cancelRun(w.owner, run.id)).run;
        expect(canceled, kind).toMatchObject({ status: 'canceled', errorCode: null });
        expect(canceled.finishedAt, kind).not.toBeNull();
        const key = (await connectionOf(w.db.orm, w.connectionId)).keyCiphertext;
        expect(key === null, kind).toBe(kind === 'import');
        expect(
          await w.db.orm.select().from(importItem).where(eq(importItem.runId, run.id)),
          kind,
        ).toEqual([]);
        const audit = await w.db.orm
          .select()
          .from(auditLog)
          .where(
            and(eq(auditLog.workspaceId, w.f.workspaceId), eq(auditLog.action, 'import.canceled')),
          );
        expect(audit, kind).toHaveLength(1);
      }
    });

    it('a run that has ended stays as it ended, and an id nobody holds is not found', async () => {
      const w = await connected();
      const dry = await finishedDryRun(w);
      const answer = ok(await w.service.cancelRun(w.admin, dry.id));
      expect(answer.run.status).toBe('done');
      for (const id of [crypto.randomUUID(), 'not-a-uuid']) {
        expect(await w.service.cancelRun(w.admin, id)).toEqual(refusal('not_found', 404));
      }
      const other = await connected();
      expect(await w.service.cancelRun(w.admin, (await finishedDryRun(other)).id)).toEqual(
        refusal('not_found', 404),
      );
    });

    it('a paused or queued run can be canceled, and then a new one can start', async () => {
      const w = await connected();
      const { run } = ok(await w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS }));
      await w.db.orm
        .update(importRun)
        .set({ status: 'paused', errorCode: 'unauthorized' })
        .where(eq(importRun.id, run.id));
      ok(await w.service.cancelRun(w.admin, run.id));
      ok(await w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS }));
    });
  });

  describe('disconnecting', () => {
    it('removes the key and ends the connection, unless a run is moving; nothing to disconnect is not found', async () => {
      const w = await connected();
      const { run } = ok(await w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS }));
      expect(await w.service.disconnect(w.admin)).toEqual(refusal('run_active', 409));
      await w.db.orm
        .update(importRun)
        .set({ status: 'paused', errorCode: 'unauthorized' })
        .where(eq(importRun.id, run.id));
      ok(await w.service.disconnect(w.admin));
      const row = await connectionOf(w.db.orm, w.connectionId);
      expect(row.endedAt).toBeInstanceOf(Date);
      expect(row.keyCiphertext).toBeNull();
      expect(await w.service.disconnect(w.admin)).toEqual(refusal('not_found', 404));
    });
  });

  describe('the state', () => {
    it('shows the connection without its key, the run, the dry run an import may follow and the teams being moved', async () => {
      const w = await connected();
      const dry = await finishedDryRun(w);
      const t = await freshTeam(w.db, w.f, 'MV1');
      await w.db.orm.update(team).set({ movingFrom: 'linear' }).where(eq(team.id, t.team.id));
      const state = ok(await w.service.getState(w.admin));
      expect(state).toMatchObject({
        enabled: true,
        tlsChecksOff: false,
        connection: { id: w.connectionId, keyPresent: true, mine: true },
        run: { id: dry.id },
        dryRun: { id: dry.id },
        heldTeams: [{ id: t.team.id, key: 'MV1', name: 'Team MV1' }],
        hiddenHeldTeams: 0,
      });
      expect(JSON.stringify(state)).not.toContain(fake.keys.owner);
      expect(JSON.stringify(state)).not.toContain('v1.');
      // A dry run of a day ago is not offered any more.
      clock.current = new Date(clock.current.getTime() + 25 * HOUR);
      try {
        const later = ok(await w.service.getState(w.admin));
        expect(later).toMatchObject({ dryRun: null, connection: { keyPresent: false } });
      } finally {
        clock.current = new Date();
      }
    });

    it('does not list a held private team to an administrator who is not in it: a number', async () => {
      const w = await connected();
      const t = await freshTeam(w.db, w.f, 'PRV');
      await w.db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, t.team.id), eq(teamMember.memberId, w.f.members.admin.id)),
        );
      await w.db.orm
        .update(team)
        .set({ movingFrom: 'linear', private: true })
        .where(eq(team.id, t.team.id));
      const state = ok(await w.service.getState(w.admin));
      expect(state).toMatchObject({ heldTeams: [], hiddenHeldTeams: 1 });
      expect(JSON.stringify(state)).not.toContain('PRV');
      const owner = ok(await w.service.getState(w.owner));
      expect(owner).toMatchObject({ heldTeams: [{ key: 'PRV' }], hiddenHeldTeams: 0 });
    });
  });

  describe('the report, as each reader may see it', () => {
    /**
     * A private team here ("team-ops", the owner is in it, the administrator is not), a public one ("team-eng"), one
     * that does not exist here yet and is private there ("team-new"), one public there ("team-pub"); a finished plan
     * with lines about each, about a file of each of the first two and about nothing.
     */
    async function hereTeam(
      w: Awaited<ReturnType<typeof connected>>,
      external: string,
      key: string,
      isPrivate: boolean,
      members: (keyof WorkspaceFixture['members'])[],
    ) {
      const id = importedId(w.f.workspaceId, 'team', external);
      await w.db.orm.insert(team).values({
        id,
        workspaceId: w.f.workspaceId,
        key,
        name: `Name ${key}`,
        private: isPrivate,
      });
      await w.db.orm.insert(workflowState).values(
        defaultWorkflowStates().map((state) => ({
          workspaceId: w.f.workspaceId,
          teamId: id,
          ...state,
        })),
      );
      for (const who of members)
        await w.db.orm
          .insert(teamMember)
          .values({ workspaceId: w.f.workspaceId, teamId: id, memberId: w.f.members[who].id });
      return id;
    }

    async function scene() {
      const w = await connected();
      const opsId = await hereTeam(w, 'team-ops', 'OPSX', true, ['owner', 'member']);
      const engId = await hereTeam(w, 'team-eng', 'ENGX', false, [
        'owner',
        'admin',
        'member',
        'guest',
      ]);
      // An issue of each team holds a file.
      const issues: Record<string, string> = {};
      for (const [name, teamId] of [
        ['ops', opsId],
        ['eng', engId],
      ] as const) {
        const made = await makeIssue(w.db, w.f, teamId, `Issue of ${name}`);
        issues[name] = made.id;
      }
      const summary = {
        counts: { issue: { found: 12, create: 12, update: 0, same: 0, conflict: 0, skipped: 0 } },
        teams: [
          {
            externalId: 'team-ops',
            key: 'OPSX',
            name: SECRET_TITLE,
            private: true,
            effectivePrivate: true,
            blocked: false,
            members: 2,
            pending: 0,
          },
          {
            externalId: 'team-eng',
            key: 'ENGX',
            name: 'Engineering',
            private: false,
            effectivePrivate: false,
            blocked: false,
            members: 4,
            pending: 0,
          },
          {
            externalId: 'team-new',
            key: 'NEWX',
            name: 'Not here yet, private there',
            private: true,
            effectivePrivate: true,
            blocked: false,
            members: 1,
            pending: 1,
          },
          {
            externalId: 'team-pub',
            key: 'PUBX',
            name: 'Not here yet, public there',
            private: false,
            effectivePrivate: false,
            blocked: false,
            members: 1,
            pending: 0,
          },
        ],
        people: [
          { externalId: 'u1', name: 'Ada Example', how: 'ref', active: true, mayJoinPrivate: true },
        ],
        peopleTotal: 1,
        exposure: [
          {
            teamExternalId: 'team-ops',
            sees: [w.f.members.owner.id],
            extra: [
              {
                memberId: w.f.members.owner.id,
                name: 'Somebody Private',
                why: 'cannot_see_it_there',
              },
            ],
            pending: [],
          },
          { teamExternalId: 'team-eng', sees: [w.f.members.admin.id], extra: [], pending: [] },
        ],
        files: { count: 2 },
        blockers: 1,
      };
      const note = (over: Partial<ImportNote>): Partial<ImportNote> => ({
        code: 'conflict',
        severity: 'warning',
        ...over,
      });
      const dry = await finishedDryRun(w, {
        options: { ...OPTIONS, teamIds: ['team-ops', 'team-eng', 'team-new', 'team-pub'] },
        summary,
        notes: [
          ...Array.from({ length: 3 }, (_, i) =>
            note({
              teamExternalId: 'team-ops',
              identifier: `${SECRET_TITLE} ${i}`,
              kind: 'issue',
              data: { field: 'title', source: SECRET_TITLE, here: 'x' },
            }),
          ),
          ...Array.from({ length: 2 }, (_, i) =>
            note({ teamExternalId: 'team-eng', identifier: `ENG-${i}`, kind: 'issue' }),
          ),
          note({ teamExternalId: 'team-new', identifier: 'Future private thing' }),
          note({ teamExternalId: 'team-pub', identifier: 'Future public thing' }),
          note({ teamExternalId: 'team-unknown', identifier: 'Nothing is known about this team' }),
          note({ code: 'person_not_joined', severity: 'info', identifier: 'A person' }),
          note({
            code: 'file_failed',
            kind: 'issue',
            data: {
              ownerType: 'issue',
              ownerId: issues.ops as string,
              fileId: crypto.randomUUID(),
              code: 'not_found',
            },
          }),
          note({
            code: 'file_failed',
            kind: 'issue',
            data: {
              ownerType: 'issue',
              ownerId: issues.eng as string,
              fileId: crypto.randomUUID(),
              code: 'not_found',
            },
          }),
        ],
      });
      return { ...w, dry, opsId, engId, issues };
    }

    it('an outside administrator gets counts, not titles, for a private team they are not in', async () => {
      const s = await scene();
      // Not the one who typed the key: another administrator.
      const second = await addAdmin(s);
      const detail = ok(await s.service.getRun(second, s.dry.id));
      const report = detail.report;
      expect(report?.teams.map((t) => t.externalId).sort()).toEqual(['team-eng', 'team-pub']);
      expect(report?.hiddenTeams).toBe(2);
      expect(report?.exposure.map((e) => e.teamExternalId)).toEqual(['team-eng']);
      expect(report?.blockers).toBe(1);
      expect(report?.counts.issue?.found).toBe(12);
      const page = ok(await s.service.listNotes(second, s.dry.id, {}));
      // ops (3) + new (1) + unknown (1) + the file of the ops issue (1) are only counted.
      expect(page.hidden).toBe(6);
      expect(page.notes.map((n) => n.identifier).sort()).toEqual(
        ['A person', 'ENG-0', 'ENG-1', 'Future public thing', null].sort(),
      );
      // The options the run was made with are what the person who started it chose: opaque ids of the other tool, which
      // whoever repeats the run needs. Everything else of the answers is judged without them.
      expect(detail.run.options.teamIds).toEqual(['team-ops', 'team-eng', 'team-new', 'team-pub']);
      const everything = JSON.stringify([
        { ...detail, run: { ...detail.run, options: null } },
        page,
      ]);
      for (const secret of [
        SECRET_TITLE,
        'OPSX',
        'team-ops',
        'team-new',
        'NEWX',
        'Somebody Private',
        'Future private thing',
        'Nothing is known',
        s.issues.ops as string,
      ]) {
        expect(everything, secret).not.toContain(secret);
      }
    });

    it('whoever typed the key sees a team that is not here yet, private there; a member of the team sees it', async () => {
      const s = await scene();
      const typed = ok(await s.service.listNotes(s.admin, s.dry.id, {}));
      expect(typed.notes.map((n) => n.identifier)).toContain('Future private thing');
      expect(typed.hidden).toBe(5);
      expect(JSON.stringify(typed)).not.toContain(SECRET_TITLE);
      const detail = ok(await s.service.getRun(s.admin, s.dry.id));
      expect(detail.report?.teams.map((t) => t.externalId).sort()).toEqual([
        'team-eng',
        'team-new',
        'team-pub',
      ]);

      const owner = ok(await s.service.listNotes(s.owner, s.dry.id, {}));
      expect(owner.notes.map((n) => n.identifier)).toContain(`${SECRET_TITLE} 0`);
      expect(owner.hidden).toBe(2);
      const ownerReport = ok(await s.service.getRun(s.owner, s.dry.id)).report;
      expect(ownerReport?.teams.map((t) => t.externalId)).toContain('team-ops');
      expect(ownerReport?.exposure.map((e) => e.teamExternalId)).toContain('team-ops');
    });

    it('a line about a file is seen by whoever sees the object that holds it, and a file line has no address', async () => {
      const s = await scene();
      const second = await addAdmin(s);
      const outside = ok(await s.service.listNotes(second, s.dry.id, { code: 'file_failed' }));
      expect(outside.notes).toHaveLength(1);
      expect(outside.notes[0]?.data.ownerId).toBe(s.issues.eng);
      expect(outside.hidden).toBe(1);
      const inside = ok(await s.service.listNotes(s.owner, s.dry.id, { code: 'file_failed' }));
      expect(inside.notes).toHaveLength(2);
      expect(inside.hidden).toBe(0);
      for (const n of inside.notes) expect(n.url).toBeNull();
    });

    it('a page holds 50 lines and says where the next one starts; a code narrows the selection', async () => {
      const w = await connected();
      const dry = await finishedDryRun(w, {
        notes: [
          ...Array.from({ length: 120 }, () => ({
            code: 'conflict' as const,
            severity: 'warning' as const,
          })),
          ...Array.from({ length: 7 }, () => ({
            code: 'person_not_joined' as const,
            severity: 'info' as const,
          })),
        ],
      });
      const seen = new Set<string>();
      let cursor: string | undefined;
      const sizes: number[] = [];
      for (let i = 0; i < 6; i++) {
        const page = ok(await w.service.listNotes(w.admin, dry.id, { cursor }));
        sizes.push(page.notes.length);
        for (const n of page.notes) seen.add(n.id);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(sizes).toEqual([50, 50, 27]);
      expect(seen.size).toBe(127);
      const some = ok(await w.service.listNotes(w.admin, dry.id, { code: 'person_not_joined' }));
      expect(some.notes).toHaveLength(7);
      expect(some.nextCursor).toBeNull();
      expect(await w.service.listNotes(w.admin, dry.id, { cursor: 'x' })).toEqual(
        refusal('invalid_input', 400),
      );
    });

    it('a run of another workspace is not found, and the report of a run with no plan yet is null', async () => {
      const w = await connected();
      const other = await connected();
      const foreign = await finishedDryRun(other);
      expect(await w.service.getRun(w.admin, foreign.id)).toEqual(refusal('not_found', 404));
      expect(await w.service.listNotes(w.admin, foreign.id, {})).toEqual(refusal('not_found', 404));
      const mine = await finishedDryRun(w);
      expect(ok(await w.service.getRun(w.admin, mine.id)).report).toBeNull();
    });

    async function addAdmin(s: { db: Db; f: WorkspaceFixture }) {
      const { addMember } = await import('../../test/fixtures.ts');
      const second = await addMember(s.db.orm, s.f.workspaceId, 'admin');
      const { loadActor } = await import('../../permissions/load-actor.ts');
      const actor = await loadActor(s.db.orm, s.f.workspaceId, second.id);
      if (!actor) throw new Error('no actor');
      return actor;
    }
  });

  describe('finishing the move of a team', () => {
    async function held(over: { isPrivate?: boolean; counter?: number } = {}) {
      const w = await connected();
      const t = await freshTeam(w.db, w.f, `F${Math.floor(Math.random() * 9000 + 1000)}`);
      await w.db.orm
        .update(team)
        .set({
          movingFrom: 'linear',
          private: over.isPrivate ?? false,
          issueCounter: over.counter ?? 0,
        })
        .where(eq(team.id, t.team.id));
      return { ...w, team: t.team, stateId: t.stateId };
    }
    const movingOf = async (db: Db, id: string) =>
      (await db.orm.select({ m: team.movingFrom }).from(team).where(eq(team.id, id)))[0]?.m;

    it('clears the hold, records who did it, and tells the open requests once it is committed', async () => {
      const w = await held();
      const answer = ok(await w.service.finishMove(w.admin, { teamIds: [w.team.id] }));
      expect(answer).toEqual({ finished: [w.team.id] });
      expect(await movingOf(w.db, w.team.id)).toBeNull();
      const audit = await w.db.orm
        .select()
        .from(auditLog)
        .where(
          and(eq(auditLog.workspaceId, w.f.workspaceId), eq(auditLog.action, 'import.finished')),
        );
      expect(audit).toMatchObject([
        { actorMemberId: w.f.members.admin.id, targetType: 'team', targetId: w.team.id },
      ]);
      expect(w.bus.calls).toEqual([{ workspaceId: w.f.workspaceId, memberIds: 'all' }]);
    });

    it('new issues are allowed again, and the first number is the highest one plus one', async () => {
      const w = await held({ counter: 41 });
      const member = await actorOf(w.db, w.f, 'member');
      const refused = await createIssue(w.db.orm, member, {
        teamId: w.team.id,
        title: 'Too early',
      });
      expect(refused.ok).toBe(false);
      ok(await w.service.finishMove(w.admin, { teamIds: [w.team.id] }));
      const created = await createIssue(w.db.orm, member, {
        teamId: w.team.id,
        title: 'After the move',
      });
      expect(created.ok).toBe(true);
      const numbers = await w.db.orm
        .select({ n: issue.number })
        .from(issue)
        .where(eq(issue.teamId, w.team.id));
      expect(numbers.map((r) => r.n)).toEqual([42]);
    });

    it('the tick then plans the next cycles without a duplicate', async () => {
      const w = await held();
      await w.db.orm
        .update(team)
        .set({ cyclesEnabled: true, cycleWeeks: 1 })
        .where(eq(team.id, w.team.id));
      const tick = (at: string) =>
        tickCycles(w.db.orm, new Date(at), { teamIds: [w.team.id], log: () => {} });
      await tick('2027-04-07T10:00:00Z');
      expect(await w.db.orm.select().from(cycle).where(eq(cycle.teamId, w.team.id))).toHaveLength(
        0,
      );
      ok(await w.service.finishMove(w.admin, { teamIds: [w.team.id] }));
      await tick('2027-04-07T10:00:00Z');
      const planned = await w.db.orm
        .select()
        .from(cycle)
        .where(eq(cycle.teamId, w.team.id))
        .orderBy(asc(cycle.startsAt));
      expect(planned.length).toBeGreaterThan(0);
      await tick('2027-04-07T10:00:05Z');
      const again = await w.db.orm
        .select()
        .from(cycle)
        .where(eq(cycle.teamId, w.team.id))
        .orderBy(asc(cycle.startsAt));
      expect(again.map((c) => c.id)).toEqual(planned.map((c) => c.id));
      expect(new Set(again.map((c) => c.startsAt.toISOString())).size).toBe(again.length);
    });

    it('is refused during a run, with nothing changed', async () => {
      const w = await held();
      const { run } = ok(await w.service.startRun(w.admin, { kind: 'dry_run', options: OPTIONS }));
      expect(await w.service.finishMove(w.admin, { teamIds: [w.team.id] })).toEqual(
        refusal('run_active', 409),
      );
      expect(await movingOf(w.db, w.team.id)).toBe('linear');
      expect(w.bus.calls).toEqual([]);
      ok(await w.service.cancelRun(w.admin, run.id));
      ok(await w.service.finishMove(w.admin, { teamIds: [w.team.id] }));
    });

    it('names only held teams: one that is not held fails the whole call and changes none', async () => {
      const w = await held();
      const free = await freshTeam(w.db, w.f, `G${Math.floor(Math.random() * 9000 + 1000)}`);
      expect(await w.service.finishMove(w.admin, { teamIds: [w.team.id, free.team.id] })).toEqual(
        refusal('not_held', 409),
      );
      expect(await movingOf(w.db, w.team.id)).toBe('linear');
      expect(w.bus.calls).toEqual([]);
    });

    it('a private team the administrator is not in is the same answer as a team that does not exist', async () => {
      const w = await held({ isPrivate: true });
      await w.db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, w.team.id), eq(teamMember.memberId, w.f.members.admin.id)),
        );
      const hidden = await w.service.finishMove(w.admin, { teamIds: [w.team.id] });
      const missing = await w.service.finishMove(w.admin, { teamIds: [crypto.randomUUID()] });
      expect(hidden).toEqual(refusal('not_found', 404));
      expect(hidden).toEqual(missing);
      expect(await movingOf(w.db, w.team.id)).toBe('linear');
      // A member of the team, who is an owner, may.
      ok(await w.service.finishMove(w.owner, { teamIds: [w.team.id] }));
    });

    it('a team of another workspace is not found', async () => {
      const w = await held();
      const other = await held();
      expect(await w.service.finishMove(w.admin, { teamIds: [other.team.id] })).toEqual(
        refusal('not_found', 404),
      );
      expect(await movingOf(w.db, other.team.id)).toBe('linear');
    });

    it('a member or a guest cannot finish a move, and the hold stays', async () => {
      const w = await held();
      const member = await w.as('member');
      expect(await w.service.finishMove(member, { teamIds: [w.team.id] })).toEqual(
        refusal('forbidden', 403),
      );
      expect(await movingOf(w.db, w.team.id)).toBe('linear');
    });
  });
});
