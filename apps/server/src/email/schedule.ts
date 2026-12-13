// Runs the email dispatcher on a timer, in every process that serves the API (several may run: a row is claimed with
// `for update skip locked`, so each mail is taken by one of them). One run at a time; a failed run is logged by error
// name only (a database error message carries the SQL) and the next one still happens. Logs carry counts, never an
// address, a subject or a title. Without a mailer (no `SMTP_URL`) nothing is dispatched: the rows stay pending and go out
// when mail is configured.
import type { Brand } from '@torch/shared/brand';
import type { Orm } from '../db.ts';
import type { Mailer } from '../mail/mailer.ts';
import { type DispatchResult, dispatchDue } from './dispatch.ts';

const RUN_EVERY_MS = 5000;

export function startEmailDispatcher(
  orm: Orm,
  mailer: Mailer | undefined,
  opts: {
    brand: Brand;
    appUrl: string;
    everyMs?: number;
    log?: (line: string) => void;
    /** What one run does; tests replace it. */
    run?: (orm: Orm, mailer: Mailer) => Promise<DispatchResult>;
  },
): () => void {
  const log = opts.log ?? ((line: string) => console.warn(line));
  if (!mailer) {
    log('notification email is off: SMTP_URL is not set');
    return () => {};
  }
  const send = mailer;
  const work =
    opts.run ??
    ((o: Orm, m: Mailer) => dispatchDue(o, m, { brand: opts.brand, appUrl: opts.appUrl, log }));
  let running = false;

  async function run() {
    if (running) return;
    running = true;
    try {
      const result = await work(orm, send);
      if (result.sent + result.failed + result.retried > 0) {
        log(`email: ${result.sent} sent, ${result.failed} failed, ${result.retried} retried`);
      }
    } catch (error) {
      log(`email: run failed: ${error instanceof Error ? error.name : 'unknown'}`);
    } finally {
      running = false;
    }
  }

  void run();
  const timer = setInterval(() => void run(), opts.everyMs ?? RUN_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
