// The cycles of the demo team ENG, made with plain inserts (no cycle service exists to call): the team turns cycles on,
// one cycle is running and the next one is coming. `restoreDemoIssues` takes them away again.
import { createDb } from '../../../server/src/db.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

async function withDb<T>(
  run: (pool: ReturnType<typeof createDb>['pool']) => Promise<T>,
): Promise<T> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (see .env.example)');
  const db = createDb(databaseUrl);
  try {
    return await run(db.pool);
  } finally {
    await db.close();
  }
}

/** Turns cycles on for ENG and makes the running cycle (number 1) and the next one (number 2). */
export async function seedCycles(): Promise<{ running: string; next: string }> {
  return withDb(async (pool) => {
    const now = Date.now();
    await pool.query(
      `update team set cycles_enabled = true
        where key = 'ENG' and workspace_id = (select id from workspace where slug = 'demo')`,
    );
    const made: string[] = [];
    for (const [number, startsAt, started] of [
      [1, new Date(now - 3 * DAY_MS), true],
      [2, new Date(now + 11 * DAY_MS), false],
    ] as const) {
      const row = await pool.query<{ id: string }>(
        `insert into cycle (workspace_id, team_id, number, starts_at, ends_at, timezone, started_at)
         select t.workspace_id, t.id, $1, $2::timestamptz, $2::timestamptz + interval '14 days', 'UTC',
                case when $3 then $2::timestamptz end
           from team t join workspace w on w.id = t.workspace_id
          where w.slug = 'demo' and t.key = 'ENG'
         returning id`,
        [number, startsAt.toISOString(), started],
      );
      made.push(row.rows[0]?.id ?? '');
    }
    return { running: made[0] ?? '', next: made[1] ?? '' };
  });
}

/** The scheduler's close, by hand: the cycle is completed from now on. */
export async function completeCycle(cycleId: string): Promise<void> {
  await withDb(async (pool) => {
    await pool.query(`update cycle set completed_at = now() where id = $1`, [cycleId]);
  });
}
