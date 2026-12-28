// The background runner of imports: picks up a run, walks it through its steps and keeps it alive while it works. It lives
// in the server process, so the steps that tell open sync requests about a change (the access bus) run where those
// requests are.
//
// What it promises:
//  - One run is worked on by one process. A run is claimed under a row lock (`for update skip locked`) and held by a lease
//    of 60 seconds that is renewed every 15; a process that stops or dies is replaced once its lease has lapsed, from the
//    place the last `save` kept. The lease is also a token: every claim stores a fresh random holder in the run, and every
//    `save`, `note` and renewal changes the run only while that holder is still its own. A second server, or an old one
//    that wakes up late, finds another holder and is refused (and the transaction it wrote in is rolled back).
//  - A step that returns while its signal is aborted has not finished: the run keeps the step and the position. Only a step
//    that returns with the signal still quiet moves the run on.
//  - It never holds the key. The key is opened for one call at a time inside a step (`key()`), and what the runner logs
//    or stores about a failure is the class and the code of the error, never its message.
//  - A key that is refused, expired or unreadable pauses the run with that code; typing a key of the same organization
//    resumes it. A source or a database that does not answer pauses it for five minutes, five times, and then fails it.
//    A blocker of the report, or too many issues, ends it as failed with no retry.
//  - An import that ends in any way clears the key; a dry run keeps it until its day is over.
//  - A person who started a run must still be an owner or an administrator when it starts and again before the steps
//    that write and publish.
import {
  importConnection,
  importItem,
  importNote,
  importRun,
  member,
} from '@torch/shared/db/schema';
import {
  IMPORT_RUN_PHASES,
  type ImportNote,
  type ImportOptions,
  type ImportPhase,
  type ImportProgress,
  type ImportRunErrorCode,
} from '@torch/shared/import-access';
import { and, eq, isNotNull, lt, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Orm, Tx } from '../../db.ts';
import type { FileStorage } from '../../files/storage.ts';
import { importKeyContext, openSecret } from '../../secrets/box.ts';
import type { SecretsConfig } from '../../secrets/config.ts';
import type { AccessNotifier } from '../../sync/access-bus.ts';
import { LinearError } from '../linear/client.ts';
import { FetchStop } from '../linear/fetch.ts';
import { type ImportHttp, LINEAR_HTTP, type Phase, type PhaseContext } from '../phase.ts';
import { PlanStop } from '../plan.ts';
import { WriteStop } from '../write/stop.ts';
import { isActiveAdmin } from './who.ts';

type RunRow = typeof importRun.$inferSelect;

const LEASE_MS = 60_000;
const RENEW_EVERY_MS = 15_000;
const EVERY_MS = 2_000;
const RETRY_AFTER_MS = 5 * 60_000;
const MAX_RETRIES = 5;
const STOP_WAIT_MS = 10_000;
/** A paused run nobody came back to for this long is let go, and the copy it read with it. */
const IDLE_MS = 24 * 60 * 60_000;
/** How often a pass sweeps: the key's own expiry is checked where it is opened, so a minute is enough. */
const SWEEP_EVERY_MS = 60_000;
/** The steps before which a person who started an import must still be allowed to. */
const GUARDED_PHASES: readonly ImportPhase[] = ['write', 'publish'];

/** The run is not this process's any more (canceled, taken over, or the server is stopping): stop quietly. */
export class RunStopped extends Error {
  readonly code: 'canceled' | 'lost' | 'stopping';
  constructor(code: 'canceled' | 'lost' | 'stopping') {
    super(code);
    this.code = code;
  }
}
Object.defineProperty(RunStopped.prototype, 'name', { value: 'RunStopped' });

/** The key cannot be opened now: it was removed, its day is over, or it does not open with this server's key. */
export class KeyUnavailable extends Error {
  readonly code: 'key_expired';
  constructor() {
    super('key_expired');
    this.code = 'key_expired';
  }
}
Object.defineProperty(KeyUnavailable.prototype, 'name', { value: 'KeyUnavailable' });

/** What the runner says about itself: ids, steps, counts and codes. Never a message, a key or a piece of an answer. */
export type RunnerEvent = {
  event:
    | 'claimed'
    | 'phase_done'
    | 'done'
    | 'paused'
    | 'retry'
    | 'failed'
    | 'stopped'
    | 'swept'
    | 'error';
  runId?: string;
  phase?: ImportPhase;
  code?: string;
  errorClass?: string;
  attempt?: number;
  done?: number;
  total?: number | null;
  count?: number;
};

export type RunnerOptions = {
  orm: Orm;
  secrets: SecretsConfig;
  http?: ImportHttp;
  storage?: FileStorage;
  accessBus?: AccessNotifier;
  phases: Record<ImportPhase, Phase>;
  /** How often it looks for work and sweeps. Default 2 s. */
  everyMs?: number;
  /** Time a claim holds a run, how often the holder renews it. Default 60 s and 15 s. */
  leaseMs?: number;
  renewEveryMs?: number;
  /** The wait before a run that did not get an answer tries again, and how many times. Default 5 minutes, five times. */
  retryAfterMs?: number;
  maxRetries?: number;
  /** How long stopping waits for the step in progress. Default 10 s. */
  stopWaitMs?: number;
  now?: () => Date;
  log?: (event: RunnerEvent) => void;
  /** True when certificate checks are off: no run is picked up then (the key would go to an unverified host). */
  tlsChecksOff?: () => boolean;
};

export type ImportRunner = {
  /** One look for work: sweeps, then claims one run and works on it until it ends, pauses or is stopped. */
  pass(): Promise<void>;
  /** Only the sweeps. */
  sweep(): Promise<void>;
  stop(): Promise<void>;
};

const pauseCodeOf = (error: unknown): ImportRunErrorCode | null => {
  if (error instanceof KeyUnavailable) return 'key_expired';
  if (error instanceof LinearError && (error.code === 'unauthorized' || error.code === 'forbidden'))
    return 'unauthorized';
  return null;
};

const classOf = (error: unknown): { errorClass: string; code?: string } => {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length <= 64
    ? { errorClass: name, code }
    : { errorClass: name };
};

export function createImportRunner(options: RunnerOptions): ImportRunner {
  const { orm, phases } = options;
  const now = options.now ?? (() => new Date());
  const leaseMs = options.leaseMs ?? LEASE_MS;
  const renewEveryMs = options.renewEveryMs ?? RENEW_EVERY_MS;
  const retryAfterMs = options.retryAfterMs ?? RETRY_AFTER_MS;
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const stopWaitMs = options.stopWaitMs ?? STOP_WAIT_MS;
  const http = options.http ?? LINEAR_HTTP;
  const tlsChecksOff = options.tlsChecksOff ?? (() => false);
  const master = options.secrets.key;
  const log = (event: RunnerEvent) => {
    try {
      options.log?.(event);
    } catch {
      // A logger that throws must not take a run down.
    }
  };

  let stopping = false;
  let working: Promise<void> | null = null;
  let current: AbortController | null = null;
  let sweeping: Promise<void> | null = null;

  const at = (ms = 0) => new Date(now().getTime() + ms);
  const addMs = (date: Date, ms: number) => new Date(date.getTime() + ms);

  // ---- sweeps ----

  async function runSweep(): Promise<void> {
    const t = now();
    // The key of an import connection does not outlive its day.
    const cleared = await orm
      .update(importConnection)
      .set({ keyCiphertext: null })
      .where(and(isNotNull(importConnection.keyCiphertext), lt(importConnection.expiresAt, t)))
      .returning({ id: importConnection.id });
    // A run nobody came back to for a day is let go.
    const idle = await orm
      .select({ id: importRun.id })
      .from(importRun)
      .where(
        and(
          eq(importRun.status, 'paused'),
          lt(importRun.leaseUntil, addMs(t, -IDLE_MS)),
          sql`${importRun.errorCode} is distinct from 'retry'`,
        ),
      );
    for (const row of idle) {
      await orm.transaction(async (tx) => {
        // Under the row lock, and judged again: a run that was resumed, canceled or ended meanwhile is left as it is.
        const [still] = await tx
          .select()
          .from(importRun)
          .where(
            and(
              eq(importRun.id, row.id),
              eq(importRun.status, 'paused'),
              lt(importRun.leaseUntil, addMs(t, -IDLE_MS)),
              sql`${importRun.errorCode} is distinct from 'retry'`,
            ),
          )
          .for('update');
        if (!still) return;
        const [run] = await tx
          .update(importRun)
          .set({ status: 'failed', errorCode: 'idle_expired', finishedAt: t, leaseUntil: null })
          .where(eq(importRun.id, still.id))
          .returning();
        if (run) await afterEnd(tx, run);
      });
    }
    // A key whose owner cannot stand behind it any more is not kept.
    const orphaned = await orm
      .update(importConnection)
      .set({ keyCiphertext: null })
      .where(
        and(
          isNotNull(importConnection.keyCiphertext),
          sql`not exists (select 1 from ${member} where ${member.workspaceId} = ${importConnection.workspaceId} and ${member.id} = ${importConnection.createdBy} and ${member.kind} = 'person' and ${member.role} in ('owner', 'admin') and ${member.deactivatedAt} is null)`,
        ),
      )
      .returning({ id: importConnection.id });
    // The copy read from the source is gone as soon as the run that read it has ended, whatever way it ended.
    const removed = await orm.execute(sql`
      delete from ${importItem} using ${importRun}
      where ${importItem.runId} = ${importRun.id}
        and ${importRun.status} in ('done', 'failed', 'canceled')
    `);
    const count = cleared.length + orphaned.length + idle.length + (removed.rowCount ?? 0);
    if (count > 0) log({ event: 'swept', count });
  }

  async function sweep(): Promise<void> {
    if (sweeping) return sweeping;
    sweeping = runSweep()
      .catch((error) => log({ event: 'error', ...classOf(error) }))
      .finally(() => {
        sweeping = null;
      });
    return sweeping;
  }

  /** What follows a run that has ended: an import does not keep the key, and nobody needs the copy any more. */
  async function afterEnd(
    tx: Tx,
    run: Pick<RunRow, 'id' | 'kind' | 'connectionId'>,
  ): Promise<void> {
    if (run.kind === 'import') {
      await tx
        .update(importConnection)
        .set({ keyCiphertext: null })
        .where(eq(importConnection.id, run.connectionId));
    }
    await tx.delete(importItem).where(eq(importItem.runId, run.id));
  }

  // ---- claiming ----

  async function claim(): Promise<{ run: RunRow; token: string } | null> {
    const t = now();
    const token = crypto.randomUUID();
    return orm.transaction(async (tx) => {
      const [found] = await tx
        .select({ id: importRun.id })
        .from(importRun)
        .where(
          sql`(${importRun.status} = 'queued')
            or (${importRun.status} = 'running' and ${importRun.leaseUntil} < ${t})
            or (${importRun.status} = 'paused' and ${importRun.errorCode} = 'retry' and ${importRun.leaseUntil} <= ${t})`,
        )
        .orderBy(importRun.createdAt)
        .limit(1)
        .for('update', { skipLocked: true });
      if (!found) return null;
      const [run] = await tx
        .update(importRun)
        .set({
          status: 'running',
          startedAt: sql`coalesce(${importRun.startedAt}, ${t})`,
          leaseUntil: addMs(t, leaseMs),
          errorCode: null,
          progress: sql`${importRun.progress} || ${JSON.stringify({ leaseHolder: token })}::jsonb`,
        })
        .where(eq(importRun.id, found.id))
        .returning();
      return run ? { run, token } : null;
    });
  }

  // ---- one run ----

  /** Changes the run only while it is still this holder's: zero rows is the end of this process's say in it. */
  async function holds(
    tx: Pick<Tx, 'update'>,
    runId: string,
    token: string,
    set: PgUpdateSetSource<typeof importRun>,
  ) {
    const rows = await tx
      .update(importRun)
      .set(set)
      .where(
        and(
          eq(importRun.id, runId),
          eq(importRun.status, 'running'),
          sql`${importRun.progress} ->> 'leaseHolder' = ${token}`,
        ),
      )
      .returning({ id: importRun.id });
    return rows.length > 0;
  }

  async function whyLost(runId: string): Promise<'canceled' | 'lost'> {
    const [row] = await orm
      .select({ status: importRun.status })
      .from(importRun)
      .where(eq(importRun.id, runId));
    return row?.status === 'canceled' ? 'canceled' : 'lost';
  }

  function contextOf(run: RunRow, token: string, signal: AbortSignal): PhaseContext {
    return {
      orm,
      run,
      options: run.options as ImportOptions,
      http,
      storage: options.storage,
      accessBus: options.accessBus,
      now,
      signal,
      async key() {
        if (!master) throw new KeyUnavailable();
        const [connection] = await orm
          .select({
            ciphertext: importConnection.keyCiphertext,
            expiresAt: importConnection.expiresAt,
            endedAt: importConnection.endedAt,
            createdBy: importConnection.createdBy,
          })
          .from(importConnection)
          .where(
            and(
              eq(importConnection.workspaceId, run.workspaceId),
              eq(importConnection.id, run.connectionId),
            ),
          );
        if (
          !connection ||
          connection.endedAt ||
          !connection.ciphertext ||
          connection.expiresAt.getTime() <= now().getTime()
        )
          throw new KeyUnavailable();
        // The key is its typist's: once they cannot stand behind it, nobody uses it, and it is not kept.
        if (!(await isActiveAdmin(orm, run.workspaceId, connection.createdBy))) {
          await orm
            .update(importConnection)
            .set({ keyCiphertext: null })
            .where(eq(importConnection.id, run.connectionId));
          throw new KeyUnavailable();
        }
        const plain = openSecret(
          master,
          'import-key',
          importKeyContext(run.workspaceId, run.connectionId),
          connection.ciphertext,
        );
        if (plain === null) throw new KeyUnavailable();
        return plain;
      },
      async save(position, progress: Partial<ImportProgress>, tx?: Tx) {
        const target = tx ?? orm;
        const ok = await holds(target, run.id, token, {
          position,
          progress: sql`${importRun.progress} || ${JSON.stringify(progress)}::jsonb`,
        });
        if (!ok) throw new RunStopped(await whyLost(run.id));
      },
      async note(notes: ImportNote[], tx?: Tx) {
        const write = async (target: Tx) => {
          // Touching the run takes its row lock: no other process can claim it before this transaction ends.
          const ok = await holds(target, run.id, token, {
            leaseUntil: sql`${importRun.leaseUntil}`,
          });
          if (!ok) throw new RunStopped(await whyLost(run.id));
          if (notes.length === 0) return;
          await target.insert(importNote).values(
            notes.map((n) => ({
              workspaceId: run.workspaceId,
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
        };
        if (tx) await write(tx);
        else await orm.transaction(write);
      },
    };
  }

  const starterMayRun = (run: RunRow) => isActiveAdmin(orm, run.workspaceId, run.startedBy);

  async function finish(
    run: RunRow,
    token: string,
    status: 'done' | 'failed',
    code: ImportRunErrorCode | null,
    phase?: ImportPhase,
  ) {
    await orm.transaction(async (tx) => {
      const ok = await holds(tx, run.id, token, {
        status,
        errorCode: code,
        finishedAt: now(),
        leaseUntil: null,
        ...(phase ? { phase } : {}),
      });
      // `holds` looks for a running run, and this changes it: the guard has done its job once the row is ours.
      if (!ok) return;
      await afterEnd(tx, run);
    });
  }

  async function pause(
    run: RunRow,
    token: string,
    code: ImportRunErrorCode,
    retryAt: Date | null,
    attempt?: number,
  ) {
    await orm.transaction(async (tx) => {
      await holds(tx, run.id, token, {
        status: 'paused',
        errorCode: code,
        // A run that waits for a key counts its idle day from here; one that retries is claimed again from here.
        leaseUntil: retryAt ?? now(),
        ...(attempt === undefined
          ? {}
          : {
              progress: sql`${importRun.progress} || ${JSON.stringify({ retries: attempt })}::jsonb`,
            }),
      });
    });
  }

  async function execute(claimed: { run: RunRow; token: string }): Promise<void> {
    const { token } = claimed;
    let run = claimed.run;
    const abort = new AbortController();
    current = abort;
    log({ event: 'claimed', runId: run.id, phase: run.phase });

    // The renewal on its way, if one is: never two at once, and the pass does not return before it has ended. A renewal
    // that was waiting for the row while the pass wrote it keeps the row locked until it commits, and the next claim
    // skips a locked row.
    let renewing: Promise<void> | null = null;
    const renew = setInterval(() => {
      if (renewing) return;
      renewing = (async () => {
        try {
          const ok = await orm
            .update(importRun)
            .set({ leaseUntil: at(leaseMs) })
            .where(
              and(
                eq(importRun.id, run.id),
                eq(importRun.status, 'running'),
                sql`${importRun.progress} ->> 'leaseHolder' = ${token}`,
              ),
            )
            .returning({ id: importRun.id });
          if (ok.length === 0) abort.abort(new RunStopped(await whyLost(run.id)));
        } catch (error) {
          // The database did not answer: the next renewal tries again, and a lease that lapses is taken over.
          log({ event: 'error', runId: run.id, ...classOf(error) });
        } finally {
          renewing = null;
        }
      })();
    }, renewEveryMs);
    renew.unref();

    try {
      const order = IMPORT_RUN_PHASES[run.kind];
      let index = Math.max(0, order.indexOf(run.phase));
      if (!(await starterMayRun(run))) {
        await finish(run, token, 'failed', 'starter_changed');
        log({ event: 'failed', runId: run.id, code: 'starter_changed' });
        return;
      }
      for (; index < order.length; index++) {
        const phase = order[index] as ImportPhase;
        if (abort.signal.aborted) return;
        // The row as the last step left it: its position is where this step starts.
        const [fresh] = await orm.select().from(importRun).where(eq(importRun.id, run.id));
        if (fresh?.status !== 'running') return;
        run = fresh;
        if (
          run.kind === 'import' &&
          GUARDED_PHASES.includes(phase) &&
          !(await starterMayRun(run))
        ) {
          await finish(run, token, 'failed', 'starter_changed');
          log({ event: 'failed', runId: run.id, phase, code: 'starter_changed' });
          return;
        }
        const step = phases[phase];
        await step(contextOf(run, token, abort.signal));
        // Returned with the signal aborted: not finished. Keep the step and the position.
        if (abort.signal.aborted) return;
        const next = order[index + 1];
        if (next) {
          const ok = await holds(orm, run.id, token, {
            phase: next,
            progress: sql`${importRun.progress} || '{"retries":0}'::jsonb`,
          });
          if (!ok) return;
          log({ event: 'phase_done', runId: run.id, phase });
        } else {
          await finish(run, token, 'done', null);
          log({ event: 'done', runId: run.id, phase });
        }
      }
    } catch (error) {
      if (error instanceof RunStopped || abort.signal.aborted) {
        log({
          event: 'stopped',
          runId: run.id,
          code: error instanceof RunStopped ? error.code : 'stopping',
        });
        return;
      }
      await settle(run, token, error);
    } finally {
      clearInterval(renew);
      // Bounded by the database's own limits on a connection and a statement; `stop` waits no longer than its bound.
      await renewing;
      current = null;
    }
  }

  /** What a step that threw means for the run. */
  async function settle(run: RunRow, token: string, error: unknown): Promise<void> {
    const info = classOf(error);
    try {
      if (error instanceof PlanStop) {
        await finish(run, token, 'failed', 'blocked');
        return log({ event: 'failed', runId: run.id, phase: run.phase, code: 'blocked' });
      }
      if (error instanceof FetchStop) {
        await finish(run, token, 'failed', 'too_many_issues');
        return log({ event: 'failed', runId: run.id, phase: run.phase, code: 'too_many_issues' });
      }
      if (error instanceof WriteStop) {
        // What the write step found is not what the plan was made on: the run ends with its own code and is not tried
        // again; a new plan (a new dry run) starts from what is stored now.
        await finish(run, token, 'failed', error.code);
        return log({ event: 'failed', runId: run.id, phase: run.phase, code: error.code });
      }
      const code = pauseCodeOf(error);
      if (code) {
        await pause(run, token, code, null);
        return log({ event: 'paused', runId: run.id, phase: run.phase, code });
      }
      const [row] = await orm
        .select({ progress: importRun.progress })
        .from(importRun)
        .where(eq(importRun.id, run.id));
      const tried = Number((row?.progress as { retries?: unknown } | undefined)?.retries ?? 0) || 0;
      if (tried >= maxRetries) {
        await finish(run, token, 'failed', 'gave_up');
        return log({ event: 'failed', runId: run.id, phase: run.phase, code: 'gave_up', ...info });
      }
      await pause(run, token, 'retry', at(retryAfterMs), tried + 1);
      log({ event: 'retry', runId: run.id, phase: run.phase, attempt: tried + 1, ...info });
    } catch (second) {
      // The database is not there to record it either: the lease lapses and another pass takes the run over.
      log({ event: 'error', runId: run.id, ...classOf(second) });
    }
  }

  let lastSweep: number | null = null;
  async function pass(): Promise<void> {
    const t = now().getTime();
    if (lastSweep === null || t - lastSweep >= SWEEP_EVERY_MS || t < lastSweep) {
      lastSweep = t;
      await sweep();
    }
    if (stopping || working || tlsChecksOff()) return;
    working = (async () => {
      try {
        const claimed = await claim();
        if (claimed) await execute(claimed);
      } catch (error) {
        log({ event: 'error', ...classOf(error) });
      } finally {
        working = null;
      }
    })();
    await working;
  }

  async function stop(): Promise<void> {
    stopping = true;
    current?.abort(new RunStopped('stopping'));
    if (working) {
      // Waits for the step to notice, up to a bound; the lease is left to lapse, so another process takes the run over.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        working,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, stopWaitMs);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    }
    await sweeping;
  }

  return { pass, sweep, stop };
}

export type StartRunnerOptions = RunnerOptions;

/** Starts the runner on its timer; the returned function stops it. Without `SECRETS_KEY` the import is off and nothing runs. */
export function startImportRunner(options: StartRunnerOptions): () => Promise<void> {
  if (!options.secrets.key) return async () => {};
  const runner = createImportRunner(options);
  const timer = setInterval(() => {
    void runner.pass();
  }, options.everyMs ?? EVERY_MS);
  timer.unref();
  void runner.pass();
  return async () => {
    clearInterval(timer);
    await runner.stop();
  };
}
