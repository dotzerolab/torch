// The release job. A sent handoff is held until `release_at`; this publishes it: it sets `released_at` and nothing else
// yet (the outbox event, and through it the notifications and the mail, follow from the release in the same
// transaction). Several processes may run it: a batch locks the rows it takes with `skip locked`, so each handoff is
// released once, and a send taken back at the last moment waits on the same row lock and loses to the release.
import { handoff } from '@torch/shared/db/schema';
import { and, asc, eq, inArray, isNull, lte } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';

const BATCH = 100;
const RUN_EVERY_MS = 5000;

/**
 * Releases every handoff whose window has closed, in batches. Never a canceled one, and never one already released.
 * `workspaceId` narrows the run to one workspace (tests share a database); without it every workspace is served.
 */
export async function releaseDue(
  orm: Orm,
  opts: { now?: () => Date; limit?: number; workspaceId?: string } = {},
): Promise<{ released: number }> {
  const now = (opts.now ?? (() => new Date()))();
  const limit = opts.limit ?? BATCH;
  let released = 0;
  for (;;) {
    const done = await orm.transaction(async (tx) => {
      const due = await tx
        .select({ id: handoff.id })
        .from(handoff)
        .where(
          and(
            isNull(handoff.releasedAt),
            isNull(handoff.canceledAt),
            lte(handoff.releaseAt, now),
            opts.workspaceId ? eq(handoff.workspaceId, opts.workspaceId) : undefined,
          ),
        )
        .orderBy(asc(handoff.releaseAt), asc(handoff.id))
        .limit(limit)
        .for('update', { skipLocked: true });
      if (due.length === 0) return 0;
      await tx
        .update(handoff)
        .set({ releasedAt: now })
        .where(
          inArray(
            handoff.id,
            due.map((row) => row.id),
          ),
        );
      return due.length;
    });
    released += done;
    if (done < limit) break;
  }
  return { released };
}

/**
 * Runs `releaseDue` every few seconds, one run at a time. A failed run is logged by error name and code only (the
 * message of a database error carries the SQL) and the next one still happens. Logs counts, never rows. Returns the
 * function that stops it.
 */
export function startHandoffRelease(
  orm: Orm,
  opts: { everyMs?: number; now?: () => Date; log?: (line: string) => void } = {},
): () => void {
  const log = opts.log ?? ((line: string) => console.info(line));
  let running = false;

  async function run() {
    if (running) return;
    running = true;
    try {
      const { released } = await releaseDue(orm, opts.now ? { now: opts.now } : {});
      if (released > 0) log(`handoff release: ${released} released`);
    } catch (error) {
      console.error(
        'handoff release failed:',
        error instanceof Error ? error.name : 'unknown',
        databaseErrorInfo(error).code ?? '',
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
