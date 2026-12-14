// The cycle clock of a spec: the scheduler's tick run by hand at an instant the spec chooses, for the demo team ENG only.
// The stack's own scheduler runs on the real clock every minute; the instants here are derived from the real clock so
// that what it plans at the real time is exactly what the spec made (a no-op for it): the first window is the last
// chosen weekday before now, so the running cycle really is running and the next one starts at the real next boundary.
import { firstCycleStart } from '@torch/shared/planning/calendar';
import { tickCycles } from '../../../server/src/cycles/tick.ts';
import { createDb } from '../../../server/src/db.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export type EngCycleSettings = {
  timezone: string;
  weeks: number;
  startWeekday: number;
  startMinute: number;
};

async function withDb<T>(run: (db: ReturnType<typeof createDb>) => Promise<T>): Promise<T> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (see .env.example)');
  const db = createDb(databaseUrl);
  try {
    return await run(db);
  } finally {
    await db.close();
  }
}

/** Rows of a query on the e2e database. */
export async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
  return withDb(async (db) => (await db.pool.query<T>(sql, params)).rows);
}

const DEMO_ENG = `from team t join workspace w on w.id = t.workspace_id where w.slug = 'demo' and t.key = 'ENG'`;

export async function engTeamId(): Promise<string> {
  const [row] = await rows<{ id: string }>(`select t.id ${DEMO_ENG}`);
  if (!row) throw new Error('the demo team ENG is missing');
  return row.id;
}

/** The team's cycle settings as the database holds them. */
export async function engSettings(): Promise<EngCycleSettings & { enabled: boolean }> {
  const [row] = await rows<{
    timezone: string;
    cycle_weeks: number;
    cycle_start_weekday: number;
    cycle_start_minute: number;
    cycles_enabled: boolean;
  }>(
    `select t.timezone, t.cycle_weeks, t.cycle_start_weekday, t.cycle_start_minute, t.cycles_enabled ${DEMO_ENG}`,
  );
  if (!row) throw new Error('the demo team ENG is missing');
  return {
    timezone: row.timezone,
    weeks: row.cycle_weeks,
    startWeekday: row.cycle_start_weekday,
    startMinute: row.cycle_start_minute,
    enabled: row.cycles_enabled,
  };
}

/** Every cycle setting of ENG back to what a team starts with. */
export async function resetEngSettings(): Promise<void> {
  await rows(
    `update team set cycles_enabled = false, timezone = 'UTC', cycle_weeks = 2, cycle_start_weekday = 1,
            cycle_start_minute = 0, cycle_upcoming = 2
      where key = 'ENG' and workspace_id = (select id from workspace where slug = 'demo')`,
  );
}

/** The cycle moves in the history of the demo issues (a spec's own, and what an earlier run left behind). */
export async function clearCycleHistory(): Promise<void> {
  await rows(
    `delete from issue_activity
      where field = 'cycleId' and workspace_id = (select id from workspace where slug = 'demo')`,
  );
}

/** Takes away the cycles the stack's own scheduler may have planned since the settings changed. */
export async function clearEngCycles(): Promise<void> {
  await rows(
    `update issue set cycle_id = null where cycle_id in (select c.id from cycle c where c.team_id = (select t.id ${DEMO_ENG}))`,
  );
  await rows(
    `delete from cycle_day where cycle_id in (select c.id from cycle c where c.team_id = (select t.id ${DEMO_ENG}))`,
  );
  await rows(`delete from cycle where team_id = (select t.id ${DEMO_ENG})`);
}

/**
 * The window of the cycle that is running now and where it ends: it started on the last chosen weekday and time before
 * `now` and ends on the next one. Counted on the team's calendar, so a daylight-saving week is its real length.
 */
export function runningWindow(settings: EngCycleSettings, now = new Date()) {
  const ends = firstCycleStart(settings, new Date(now.getTime() + 1));
  const starts = firstCycleStart(settings, new Date(ends.getTime() - 7 * DAY_MS - 12 * HOUR_MS));
  return { starts, ends };
}

/** The scheduler's tick for ENG at an instant (the tick is safe to repeat): what it did, as counts. */
export async function tickAt(instant: Date) {
  const teamId = await engTeamId();
  return withDb((db) => tickCycles(db.orm, instant, { teamIds: [teamId], log: () => {} }));
}
