// Runs the cycle tick on a timer, in every process that serves the API (several may run: a team is taken `for no key
// update skip locked`, so each team is handled by one of them at a time, and handling it twice changes nothing). One run
// at a time; a run that fails is logged by error name and SQLSTATE only (the message of a database error carries the SQL)
// and the next one still happens. The timer is unref'd: it never keeps the process alive. Logs carry counts, never a team
// name, an id or an issue title.
import type { Orm } from '../db.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { type TickCounts, tickCycles } from './tick.ts';

const RUN_EVERY_MS = 60_000;

export function startCycleSchedule(
  orm: Orm,
  opts: {
    everyMs?: number;
    now?: () => Date;
    log?: (line: string) => void;
    /** What one run does; tests replace it. */
    run?: (orm: Orm, now: Date, log: (line: string) => void) => Promise<TickCounts>;
  } = {},
): () => void {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const now = opts.now ?? (() => new Date());
  const work = opts.run ?? ((o, at, l) => tickCycles(o, at, { log: l }));
  let running = false;

  async function run() {
    if (running) return;
    running = true;
    try {
      const counts = await work(orm, now(), log);
      if (counts.started + counts.closed + counts.created + counts.rolledOver + counts.days > 0) {
        log(
          `cycles: ${counts.teams} teams, started ${counts.started}, closed ${counts.closed}, created ${counts.created}, rolled over ${counts.rolledOver}, days ${counts.days}`,
        );
      }
    } catch (error) {
      const { code } = databaseErrorInfo(error);
      log(
        `cycles: run failed: ${error instanceof Error ? error.name : 'unknown'}${code ? ` ${code}` : ''}`,
      );
    } finally {
      running = false;
    }
  }

  void run();
  const timer = setInterval(() => void run(), opts.everyMs ?? RUN_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
