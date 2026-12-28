import {
  importConnection,
  importItem,
  importNote,
  importRun,
  member,
} from '@torch/shared/db/schema';
import { IMPORT_PHASES, type ImportPhase } from '@torch/shared/import-access';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import {
  connectionOf,
  idlePhases,
  runOf,
  seedRun,
  sleep,
  testSecrets,
  until,
} from '../../test/import-runs.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { spyOnPool } from '../../test/statement-spy.ts';
import { LinearError } from '../linear/client.ts';
import { FetchStop } from '../linear/fetch.ts';
import type { Phase, PhaseContext } from '../phase.ts';
import { PlanStop } from '../plan.ts';
import { WriteStop } from '../write/stop.ts';
import { createImportRunner, type RunnerEvent, type RunnerOptions, RunStopped } from './runner.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[import/runs/runner.test] SKIPPED: DATABASE_URL is not set.');
}

const SECOND = 1_000;

describe.skipIf(!databaseUrl)('the import runner', () => {
  const getDb = useSharedDatabase();
  const secrets = testSecrets();
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });
  // The runner takes the oldest run of the whole database: what an earlier test left in flight must not be picked up.
  beforeEach(async () => {
    await getDb()
      .orm.update(importRun)
      .set({ status: 'canceled' })
      .where(sql`${importRun.status} in ('queued', 'running', 'paused')`);
  });

  const clock = (start = new Date()) => {
    const state = { current: start };
    return {
      state,
      now: () => new Date(state.current),
      advance: (ms: number) => (state.current = new Date(state.current.getTime() + ms)),
    };
  };

  function runner(over: Partial<RunnerOptions> & { phases: RunnerOptions['phases'] }) {
    const events: RunnerEvent[] = [];
    const r = createImportRunner({
      orm: getDb().orm,
      secrets,
      renewEveryMs: 20,
      retryAfterMs: 0,
      stopWaitMs: 500,
      log: (event) => events.push(event),
      ...over,
    });
    stops.push(() => r.stop());
    return { runner: r, events };
  }

  async function world(
    kind: 'dry_run' | 'import' = 'dry_run',
    over: Parameters<typeof seedRun>[3] = {},
  ) {
    const db = getDb();
    const fixture = await createWorkspaceFixture(db.orm);
    const seeded = await seedRun(db.orm, fixture, secrets, { kind, ...over });
    return { db, fixture, ...seeded };
  }

  it('works a dry run through reading and planning, in order, and ends it as done', async () => {
    const { db, runId } = await world();
    const seen: ImportPhase[] = [];
    const record =
      (p: ImportPhase): Phase =>
      async () =>
        void seen.push(p);
    const { runner: r } = runner({
      phases: idlePhases({ fetch: record('fetch'), plan: record('plan'), write: record('write') }),
    });
    await r.pass();
    expect(seen).toEqual(['fetch', 'plan']);
    const row = await runOf(db.orm, runId);
    expect(row).toMatchObject({ status: 'done', errorCode: null, leaseUntil: null });
    expect(row.finishedAt).toBeInstanceOf(Date);
  });

  it('works an import through all six steps', async () => {
    const { db, runId } = await world('import');
    const seen: ImportPhase[] = [];
    const record =
      (p: ImportPhase): Phase =>
      async () =>
        void seen.push(p);
    const phases = idlePhases(
      Object.fromEntries(IMPORT_PHASES.map((p) => [p, record(p)])) as Partial<
        Record<ImportPhase, Phase>
      >,
    );
    await runner({ phases }).runner.pass();
    expect(seen).toEqual(['fetch', 'plan', 'write', 'publish', 'files', 'close']);
    expect((await runOf(db.orm, runId)).status).toBe('done');
  });

  it('two runners, one run: executed once', async () => {
    const { db, runId } = await world();
    let calls = 0;
    const slow: Phase = async () => {
      calls++;
      await sleep(150);
    };
    const a = runner({ phases: idlePhases({ fetch: slow }) }).runner;
    const b = runner({ phases: idlePhases({ fetch: slow }) }).runner;
    await Promise.all([a.pass(), b.pass()]);
    expect(calls).toBe(1);
    expect((await runOf(db.orm, runId)).status).toBe('done');
  });

  it('a runner that dies is replaced after 60 s, from the stored position', async () => {
    const { db, runId } = await world();
    const time = clock();
    let first: PhaseContext | undefined;
    const dying: Phase = async (ctx) => {
      first = ctx;
      await ctx.save({ page: 3 }, { done: 30 });
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
    };
    const a = runner({ now: time.now, phases: idlePhases({ fetch: dying }) }).runner;
    const working = a.pass();
    await until(async () => first && (await runOf(db.orm, runId)).position);
    // The server stops (or is killed): the lease is left to lapse, the run keeps its step and position.
    await a.stop();
    await working;
    const left = await runOf(db.orm, runId);
    expect(left).toMatchObject({ status: 'running', phase: 'fetch', position: { page: 3 } });

    // Not before the lease has lapsed.
    let resumed: Record<string, unknown> | undefined;
    const b = runner({
      now: time.now,
      phases: idlePhases({
        fetch: async (ctx) => {
          resumed = ctx.run.position;
        },
      }),
    }).runner;
    time.advance(30 * SECOND);
    await b.pass();
    expect(resumed).toBeUndefined();
    time.advance(31 * SECOND);
    await b.pass();
    expect(resumed).toEqual({ page: 3 });
    expect((await runOf(db.orm, runId)).status).toBe('done');
  });

  it('an old process that wakes up after its lease passed can neither save nor write a note, and its transaction is rolled back', async () => {
    const { db, fixture, runId } = await world();
    const time = clock();
    let old: PhaseContext | undefined;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sleeper: Phase = async (ctx) => {
      old = ctx;
      await gate;
    };
    const a = runner({ now: time.now, phases: idlePhases({ fetch: sleeper }) }).runner;
    const working = a.pass();
    await until(async () => old);
    // Its lease passes, and a second process takes the run over.
    time.advance(61 * SECOND);
    const b = runner({ now: time.now, phases: idlePhases({ fetch: async () => {} }) }).runner;
    await b.pass();
    release();
    await working;
    await db.orm
      .update(importRun)
      .set({
        status: 'running',
        leaseUntil: new Date(time.state.current.getTime() + 60_000),
        progress: sql`${importRun.progress} || '{"leaseHolder":"another"}'::jsonb`,
      })
      .where(eq(importRun.id, runId));

    const ctx = old as PhaseContext;
    await expect(ctx.save({ stale: true }, {})).rejects.toBeInstanceOf(RunStopped);
    await expect(
      ctx.note([
        {
          code: 'conflict',
          severity: 'warning',
          kind: null,
          teamExternalId: null,
          identifier: null,
          url: null,
          data: {},
        },
      ]),
    ).rejects.toBeInstanceOf(RunStopped);
    // Inside a transaction of its own: what it wrote before the refusal is rolled back with it.
    await expect(
      db.orm.transaction(async (tx) => {
        await tx.insert(importItem).values({
          workspaceId: fixture.workspaceId,
          runId,
          kind: 'team',
          externalId: 'stale',
          payload: {},
        });
        await ctx.save({ stale: true }, {}, tx);
      }),
    ).rejects.toBeInstanceOf(RunStopped);
    expect(await db.orm.select().from(importItem).where(eq(importItem.runId, runId))).toEqual([]);
    expect(await db.orm.select().from(importNote).where(eq(importNote.runId, runId))).toEqual([]);
    expect((await runOf(db.orm, runId)).position).not.toEqual({ stale: true });
  });

  it('a lease that lapsed but was never taken over still belongs to its holder', async () => {
    const { db, runId } = await world();
    const time = clock();
    let saved = false;
    const phase: Phase = async (ctx) => {
      time.advance(5 * 60 * SECOND);
      await ctx.save({ late: true }, {});
      saved = true;
    };
    await runner({ now: time.now, phases: idlePhases({ fetch: phase }) }).runner.pass();
    expect(saved).toBe(true);
    expect((await runOf(db.orm, runId)).status).toBe('done');
  });

  it('cancel during a phase: the phase is told, the run is not moved on and stays canceled', async () => {
    const { db, runId } = await world('import');
    let ctxSeen: PhaseContext | undefined;
    const waits: Phase = async (ctx) => {
      ctxSeen = ctx;
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
    };
    let writeCalled = false;
    const r = runner({
      phases: idlePhases({
        fetch: waits,
        plan: async () => {
          writeCalled = true;
        },
      }),
    }).runner;
    const working = r.pass();
    await until(async () => ctxSeen);
    await db.orm
      .update(importRun)
      .set({ status: 'canceled', finishedAt: new Date() })
      .where(eq(importRun.id, runId));
    await working;
    expect(writeCalled).toBe(false);
    const row = await runOf(db.orm, runId);
    expect(row).toMatchObject({ status: 'canceled', phase: 'fetch' });
    await expect((ctxSeen as PhaseContext).save({}, {})).rejects.toMatchObject({
      code: 'canceled',
    });
  });

  it('a step that returns while its signal is aborted has not finished: the step and the position are kept', async () => {
    const { db, runId } = await world();
    const phase: Phase = async (ctx) => {
      await ctx.save({ at: 7 }, {});
      // The server is stopping and the step returns quietly, as a step that checks its signal does.
      await a.stop();
    };
    const a = runner({ phases: idlePhases({ fetch: phase }) }).runner;
    await a.pass();
    expect(await runOf(db.orm, runId)).toMatchObject({
      status: 'running',
      phase: 'fetch',
      position: { at: 7 },
    });
  });

  describe('the key', () => {
    it('is opened inside a step, one call at a time, and is the one that was typed', async () => {
      const { key, runId, db } = await world();
      const got: string[] = [];
      await runner({
        phases: idlePhases({
          fetch: async (ctx) => void got.push(await ctx.key(), await ctx.key()),
        }),
      }).runner.pass();
      expect(got).toEqual([key, key]);
      expect((await runOf(db.orm, runId)).status).toBe('done');
    });

    it("does not open when it was removed, when its day is over, or with a ciphertext that is not this connection's", async () => {
      const donor = await world();
      await donor.db.orm
        .update(importRun)
        .set({ status: 'canceled' })
        .where(eq(importRun.id, donor.runId));
      const [other] = await donor.db.orm
        .select()
        .from(importConnection)
        .where(eq(importConnection.id, donor.connectionId));
      const scenarios: [string, Parameters<typeof seedRun>[3], boolean][] = [
        ['removed', { sealed: false }, false],
        ['expired', { expiresAt: new Date(Date.now() - 1_000) }, false],
        ['copied from another connection', {}, true],
      ];
      for (const [name, over, copy] of scenarios) {
        const w = await world('dry_run', over);
        if (copy)
          await w.db.orm
            .update(importConnection)
            .set({ keyCiphertext: other?.keyCiphertext ?? null })
            .where(eq(importConnection.id, w.connectionId));
        const results: unknown[] = [];
        await runner({
          phases: idlePhases({
            fetch: async (ctx) => {
              results.push(
                await ctx.key().then(
                  () => 'opened',
                  (e) => (e as { code: string }).code,
                ),
              );
            },
          }),
        }).runner.pass();
        expect(results, name).toEqual(['key_expired']);
      }
    });

    it('is gone after an import that ends, in any way, and after a failed one', async () => {
      for (const way of ['done', 'blocked'] as const) {
        const { db, connectionId } = await world('import');
        const phases = idlePhases({
          plan: async () => {
            if (way === 'blocked') throw new PlanStop();
          },
        });
        await runner({ phases }).runner.pass();
        expect((await connectionOf(db.orm, connectionId)).keyCiphertext, way).toBeNull();
      }
    });

    it('is still there after a dry run, and is gone once its 24 hours have passed (one pass)', async () => {
      const time = clock();
      const { db, connectionId } = await world('dry_run', { now: time.now() });
      await runner({ now: time.now, phases: idlePhases() }).runner.pass();
      expect((await connectionOf(db.orm, connectionId)).keyCiphertext).not.toBeNull();
      time.advance(24 * 3_600_000 + SECOND);
      await runner({ now: time.now, phases: idlePhases() }).runner.pass();
      expect((await connectionOf(db.orm, connectionId)).keyCiphertext).toBeNull();
    });

    it('no log line, no stored row and no note holds it, failures included', async () => {
      const { db, key, runId } = await world();
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const { runner: r, events } = runner({
        phases: idlePhases({
          fetch: async (ctx) => {
            const opened = await ctx.key();
            throw new Error(`the server said no to ${opened}`);
          },
        }),
      });
      await r.pass();
      const row = await runOf(db.orm, runId);
      const everything = JSON.stringify([events, row, spy.mock.calls, info.mock.calls]);
      expect(everything).not.toContain(key);
      expect(everything).not.toContain('the server said no');
      spy.mockRestore();
      info.mockRestore();
    });
  });

  describe('when a step throws', () => {
    it('a phase that throws with a secret in its message logs only the class and code', async () => {
      const { db, runId } = await world();
      const secret = 'sek-ret-value-1234567890';
      const thrown = Object.assign(new Error(`token ${secret} rejected`), { code: 'ECONNRESET' });
      const { runner: r, events } = runner({
        phases: idlePhases({
          fetch: async () => {
            throw thrown;
          },
        }),
      });
      await r.pass();
      const log = JSON.stringify(events);
      expect(log).not.toContain(secret);
      expect(events.find((e) => e.event === 'retry')).toMatchObject({
        errorClass: 'Error',
        code: 'ECONNRESET',
        runId,
      });
      expect(JSON.stringify(await runOf(db.orm, runId))).not.toContain(secret);
    });

    it('the key was refused: paused as unauthorized, and no other run is taken instead', async () => {
      const { db, runId } = await world();
      await runner({
        phases: idlePhases({
          fetch: async () => {
            throw new LinearError('unauthorized');
          },
        }),
      }).runner.pass();
      expect(await runOf(db.orm, runId)).toMatchObject({
        status: 'paused',
        errorCode: 'unauthorized',
      });
      // Nothing picks it up again by itself: it waits for a key.
      let calls = 0;
      await runner({ phases: idlePhases({ fetch: async () => void calls++ }) }).runner.pass();
      expect(calls).toBe(0);
    });

    it('a key that is gone: paused as key_expired', async () => {
      const { db, runId } = await world('dry_run', { sealed: false });
      await runner({
        phases: idlePhases({ fetch: async (ctx) => void (await ctx.key()) }),
      }).runner.pass();
      expect(await runOf(db.orm, runId)).toMatchObject({
        status: 'paused',
        errorCode: 'key_expired',
      });
    });

    it('the source does not answer: paused to retry, picked up again, five times, and then failed', async () => {
      const { db, runId } = await world();
      const time = clock();
      let calls = 0;
      const fail: Phase = async () => {
        calls++;
        throw new LinearError('server');
      };
      const r = runner({
        now: time.now,
        retryAfterMs: 5 * 60 * SECOND,
        phases: idlePhases({ fetch: fail }),
      }).runner;
      await r.pass();
      expect(await runOf(db.orm, runId)).toMatchObject({ status: 'paused', errorCode: 'retry' });
      // Not before five minutes.
      time.advance(4 * 60 * SECOND);
      await r.pass();
      expect(calls).toBe(1);
      for (let attempt = 2; attempt <= 6; attempt++) {
        time.advance(5 * 60 * SECOND + SECOND);
        await r.pass();
        expect(calls).toBe(attempt);
      }
      expect(await runOf(db.orm, runId)).toMatchObject({ status: 'failed', errorCode: 'gave_up' });
      time.advance(10 * 60 * SECOND);
      await r.pass();
      expect(calls).toBe(6);
    });

    // A renewal that was waiting on the row when the pass wrote it holds the row for a moment after it: the next claim
    // skips a held row, so the run would be left for later by a pass that had already said it was done.
    it('a pass that returned has no renewal in flight, and stop does not wait for one without end', async () => {
      const { db, runId } = await world();
      const renewal = /^update "import_run" set "lease_until" = \$1 where/;
      let holding = false;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const spy = spyOnPool(db.pool, {
        before: async (text) => {
          if (holding || !renewal.test(text)) return;
          holding = true;
          await held;
        },
      });
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const fail: Phase = async () => {
        while (!holding) await sleep(5);
        throw new LinearError('server');
      };
      const r = runner({ phases: idlePhases({ fetch: fail }) }).runner;
      let returned = false;
      const passing = r.pass().then(() => {
        returned = true;
      });
      try {
        while ((await runOf(db.orm, runId)).status !== 'paused') await sleep(5);
        await sleep(100);
        expect(returned).toBe(false);
        // Stopping gives up after its own bound, whatever the database does.
        await r.stop();
        expect(returned).toBe(false);
      } finally {
        release();
        await passing;
        spy.stop();
      }
    });

    it('a renewal that fails is logged and ends nothing', async () => {
      const { db, runId } = await world();
      let failed = 0;
      const spy = spyOnPool(db.pool, {
        before: async (text) => {
          if (!/^update "import_run" set "lease_until" = \$1 where/.test(text)) return;
          failed++;
          throw new Error('the database did not answer');
        },
      });
      const slow: Phase = async () => {
        while (failed === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      };
      const { runner: r, events } = runner({ phases: idlePhases({ fetch: slow }) });
      await r.pass().finally(() => spy.stop());
      expect((await runOf(db.orm, runId)).status).toBe('done');
      expect(events.some((event) => event.event === 'error')).toBe(true);
    });

    it('a database error is a retry too, and a step that works clears the count', async () => {
      const { db, runId } = await world();
      let calls = 0;
      const flaky: Phase = async () => {
        calls++;
        if (calls < 3) throw Object.assign(new Error('connection terminated'), { code: '57P01' });
      };
      const r = runner({ phases: idlePhases({ fetch: flaky }) }).runner;
      for (let i = 0; i < 3; i++) await r.pass();
      expect(calls).toBe(3);
      const row = await runOf(db.orm, runId);
      expect(row.status).toBe('done');
      expect((row.progress as { retries?: number }).retries).toBe(0);
    });

    it('a blocker ends an import as failed/blocked with no retry', async () => {
      const { db, runId } = await world('import');
      let plans = 0;
      const r = runner({
        phases: idlePhases({
          plan: async () => {
            plans++;
            throw new PlanStop();
          },
        }),
      }).runner;
      await r.pass();
      await r.pass();
      expect(plans).toBe(1);
      expect(await runOf(db.orm, runId)).toMatchObject({
        status: 'failed',
        errorCode: 'blocked',
        phase: 'plan',
      });
    });

    it('too many issues ends the run with its own code', async () => {
      const a = await world();
      await runner({
        phases: idlePhases({
          fetch: async () => {
            throw new FetchStop('too_many_issues');
          },
        }),
      }).runner.pass();
      expect(await runOf(a.db.orm, a.runId)).toMatchObject({
        status: 'failed',
        errorCode: 'too_many_issues',
      });
    });

    for (const code of ['people_changed', 'team_changed'] as const) {
      it(`a write step that finds ${code} ends the run as failed with that code and is not tried again`, async () => {
        const b = await world('import');
        let writes = 0;
        const { runner: r } = runner({
          phases: idlePhases({
            write: async () => {
              writes++;
              throw new WriteStop(code);
            },
          }),
        });
        await r.pass();
        await r.pass();
        expect(writes).toBe(1);
        expect(await runOf(b.db.orm, b.runId)).toMatchObject({
          status: 'failed',
          errorCode: code,
          phase: 'write',
        });
      });
    }
  });

  describe('who started it', () => {
    it("a demoted admin's queued run is refused at its start", async () => {
      const db = getDb();
      const fixture = await createWorkspaceFixture(db.orm);
      const seeded = await seedRun(db.orm, fixture, secrets, {
        startedBy: fixture.members.admin.id,
        kind: 'import',
      });
      await db.orm
        .update(member)
        .set({ role: 'member' })
        .where(eq(member.id, fixture.members.admin.id));
      let calls = 0;
      await runner({ phases: idlePhases({ fetch: async () => void calls++ }) }).runner.pass();
      expect(calls).toBe(0);
      expect(await runOf(db.orm, seeded.runId)).toMatchObject({
        status: 'failed',
        errorCode: 'starter_changed',
      });
      expect((await connectionOf(db.orm, seeded.connectionId)).keyCiphertext).toBeNull();
    });

    it('a person deactivated after the start is refused again before the steps that write and publish', async () => {
      for (const guarded of ['write', 'publish'] as const) {
        const db = getDb();
        const fixture = await createWorkspaceFixture(db.orm);
        const seeded = await seedRun(db.orm, fixture, secrets, {
          startedBy: fixture.members.admin.id,
          kind: 'import',
        });
        const reached: ImportPhase[] = [];
        const phases = idlePhases({
          // The person leaves while the run reads.
          plan: async () => {
            if (guarded === 'write')
              await db.orm
                .update(member)
                .set({ role: 'member' })
                .where(eq(member.id, fixture.members.admin.id));
          },
          write: async () => {
            reached.push('write');
            if (guarded === 'publish')
              await db.orm
                .update(member)
                .set({ deactivatedAt: new Date() })
                .where(eq(member.id, fixture.members.admin.id));
          },
          publish: async () => void reached.push('publish'),
        });
        await runner({ phases }).runner.pass();
        expect(reached, guarded).toEqual(guarded === 'write' ? [] : ['write']);
        expect(await runOf(db.orm, seeded.runId)).toMatchObject({
          status: 'failed',
          errorCode: 'starter_changed',
        });
      }
    });
  });

  describe('sweeps', () => {
    it('the copy read from the source goes when its run has ended, whatever way it ended, and stays while it is paused', async () => {
      const db = getDb();
      const fixture = await createWorkspaceFixture(db.orm);
      const ended = await seedRun(db.orm, fixture, secrets, { status: 'failed' });
      const paused = await seedRun(db.orm, await createWorkspaceFixture(db.orm), secrets, {
        status: 'paused',
      });
      for (const [fx, run] of [
        [fixture, ended],
        [undefined, paused],
      ] as const) {
        const ws = fx ? fx.workspaceId : (await runOf(db.orm, run.runId)).workspaceId;
        await db.orm.insert(importItem).values({
          workspaceId: ws,
          runId: run.runId,
          kind: 'team',
          externalId: 'x',
          payload: {},
        });
      }
      await db.orm
        .update(importRun)
        .set({ errorCode: 'unauthorized', leaseUntil: new Date() })
        .where(eq(importRun.id, paused.runId));
      await runner({ phases: idlePhases() }).runner.sweep();
      expect(
        await db.orm.select().from(importItem).where(eq(importItem.runId, ended.runId)),
      ).toEqual([]);
      expect(
        await db.orm.select().from(importItem).where(eq(importItem.runId, paused.runId)),
      ).toHaveLength(1);
    });

    it('a paused run nobody came back to for a day is let go, with its copy and (for an import) its key', async () => {
      const time = clock();
      const { db, runId, connectionId, fixture } = await world('import', {
        status: 'paused',
        now: time.now(),
      });
      await db.orm
        .update(importRun)
        .set({ errorCode: 'unauthorized', leaseUntil: time.now() })
        .where(eq(importRun.id, runId));
      await db.orm.insert(importItem).values({
        workspaceId: fixture.workspaceId,
        runId,
        kind: 'team',
        externalId: 'x',
        payload: {},
      });
      const r = runner({ now: time.now, phases: idlePhases() }).runner;
      time.advance(23 * 3_600_000);
      await r.sweep();
      expect((await runOf(db.orm, runId)).status).toBe('paused');
      time.advance(2 * 3_600_000);
      await r.sweep();
      expect(await runOf(db.orm, runId)).toMatchObject({
        status: 'failed',
        errorCode: 'idle_expired',
      });
      expect((await connectionOf(db.orm, connectionId)).keyCiphertext).toBeNull();
      expect(await db.orm.select().from(importItem).where(eq(importItem.runId, runId))).toEqual([]);
    });

    it('nothing is picked up while certificate checks are off', async () => {
      const { db, runId } = await world();
      let calls = 0;
      await runner({
        tlsChecksOff: () => true,
        phases: idlePhases({ fetch: async () => void calls++ }),
      }).runner.pass();
      expect(calls).toBe(0);
      expect((await runOf(db.orm, runId)).status).toBe('queued');
    });
  });

  describe('review fixes', () => {
    it('m3: a pass sweeps once a minute, not every time', async () => {
      const time = clock();
      const { db, connectionId } = await world('dry_run', { status: 'canceled', now: time.now() });
      const r = runner({ now: time.now, phases: idlePhases() }).runner;
      await r.pass();
      // The key's day passes... in the database only: the clock of the runner has not moved a minute yet.
      await db.orm
        .update(importConnection)
        .set({ expiresAt: new Date(time.now().getTime() - 1_000) })
        .where(eq(importConnection.id, connectionId));
      time.advance(30 * SECOND);
      await r.pass();
      expect((await connectionOf(db.orm, connectionId)).keyCiphertext).not.toBeNull();
      time.advance(31 * SECOND);
      await r.pass();
      expect((await connectionOf(db.orm, connectionId)).keyCiphertext).toBeNull();
    });

    it('m4: a key whose typist is not an active administrator any more is not opened, and is cleared', async () => {
      for (const change of ['demoted', 'deactivated'] as const) {
        const { db, fixture, runId, connectionId } = await world();
        await db.orm
          .update(member)
          .set(change === 'demoted' ? { role: 'member' } : { deactivatedAt: new Date() })
          .where(eq(member.id, fixture.members.owner.id));
        // The person who started the run is another administrator, still active.
        await db.orm
          .update(importRun)
          .set({ startedBy: fixture.members.admin.id })
          .where(eq(importRun.id, runId));
        let opened = false;
        await runner({
          phases: idlePhases({
            fetch: async (ctx) => {
              await ctx.key();
              opened = true;
            },
          }),
        }).runner.pass();
        expect(opened, change).toBe(false);
        expect(await runOf(db.orm, runId), change).toMatchObject({
          status: 'paused',
          errorCode: 'key_expired',
        });
        expect((await connectionOf(db.orm, connectionId)).keyCiphertext, change).toBeNull();
      }
    });

    it('m4: the sweep clears the key of a typist who left, even with no run', async () => {
      const { db, fixture, connectionId } = await world('dry_run', { status: 'canceled' });
      await db.orm
        .update(member)
        .set({ role: 'guest' })
        .where(eq(member.id, fixture.members.owner.id));
      await runner({ phases: idlePhases() }).runner.sweep();
      expect((await connectionOf(db.orm, connectionId)).keyCiphertext).toBeNull();
    });

    it('m1: the idle sweep leaves a run that was resumed or canceled while it was looking', async () => {
      const time = clock();
      const { db, runId } = await world('import', { status: 'paused', now: time.now() });
      await db.orm
        .update(importRun)
        .set({ errorCode: 'unauthorized', leaseUntil: time.now() })
        .where(eq(importRun.id, runId));
      time.advance(25 * 3_600_000);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = db.orm.transaction(async (tx) => {
        await tx.select().from(importRun).where(eq(importRun.id, runId)).for('update');
        locked();
        await gate;
        // A key was typed meanwhile: the run is queued again.
        await tx
          .update(importRun)
          .set({ status: 'queued', errorCode: null, leaseUntil: null })
          .where(eq(importRun.id, runId));
      });
      await isLocked;
      const sweeping = runner({ now: time.now, phases: idlePhases() }).runner.sweep();
      await sleep(150);
      release();
      await holder;
      await sweeping;
      expect((await runOf(db.orm, runId)).status).toBe('queued');
    });
  });

  it('a run stopped by the server keeps its lease until it lapses, and a stopped runner picks nothing up', async () => {
    const { db, runId } = await world();
    const r = runner({ phases: idlePhases() }).runner;
    await r.stop();
    await r.pass();
    expect((await runOf(db.orm, runId)).status).toBe('queued');
  });
});
