// Runs the notification consumer on a timer, in every process that serves the API (several may run: they queue on each
// workspace's cursor row). One run at a time; a failed run is logged by error name and database code only (the message of
// a database error carries the SQL) and the next one still happens; a workspace that fails does not stop the others
// (`consumeAll`). Logs counts, never a row or a text.
import type { Orm } from '../db.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { type ConsumeAllResult, consumeAll } from './consume.ts';

const RUN_EVERY_MS = 2000;

export function startNotificationConsumer(
  orm: Orm,
  opts: {
    everyMs?: number;
    log?: (line: string) => void;
    /** What one run does; tests replace it. */
    run?: (orm: Orm, log: (line: string) => void) => Promise<ConsumeAllResult>;
  } = {},
): () => void {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const work = opts.run ?? ((o, l) => consumeAll(o, { log: l }));
  let running = false;

  async function run() {
    if (running) return;
    running = true;
    try {
      const result = await work(orm, log);
      if (result.processed > 0) log(`notifications: ${result.processed} events read`);
      for (const failure of result.failed) {
        log(
          `notifications: workspace ${failure.workspaceId} failed: ${failure.name}${failure.code ? ` ${failure.code}` : ''}`,
        );
      }
    } catch (error) {
      log(
        `notifications: run failed: ${error instanceof Error ? error.name : 'unknown'} ${databaseErrorInfo(error).code ?? ''}`.trimEnd(),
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
