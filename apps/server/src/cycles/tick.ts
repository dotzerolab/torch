// The cycle tick: starts, closes and rolls over the cycles of every team whose time has come, creates the upcoming ones,
// and records the days the charts read. `tickCycles(orm, now)` is safe to run twice, concurrently, and after an outage:
// each cycle starts once, closes once, each unfinished issue moves once, each event is written once.
//
// One transaction per team (read committed; the event writer needs it). The team row is taken `for no key update skip
// locked`: a second tick, an issue create in the team or a settings change either waits its turn or skips the team.
//
// Lock order (every writer of the same rows takes them in this order, so no cycle of waits can form):
//   team row -> issue rows (by id) -> cycle rows (by number) -> rows inserted by this transaction.
// An issue update takes the issue row first and then the cycle row `for share` (issues/planning-refs.ts); the tick
// takes the issues that sit in the closing cycles first, then the closing cycles, then selects the closing cycles'
// issues once more: a row that was assigned between the first select and the cycle lock (its writer has committed by
// now, since it needed the cycle row `for share`) is in the second select. After that the tick takes no more issue
// locks, so a writer that holds an issue and waits for a cycle never waits for the tick's issue locks.
//
// A transaction that is chosen as the victim of a deadlock (40P01) or a serialization failure (40001) is run again, up
// to three times; a team that still fails is logged by SQLSTATE and left for the next run. Neither code reaches a caller.
import {
  type CycleRow,
  cycle,
  cycleDay,
  type IssueRow,
  issue,
  team,
} from '@torch/shared/db/schema';
import { localDay } from '@torch/shared/planning/calendar';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { recordIssueUpdates, type SystemActor } from '../activity/record.ts';
import type { Orm, Tx } from '../db.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { recordCycleEvent } from './events.ts';
import {
  type CycleLike,
  type CyclePlan,
  planCycles,
  rebuiltUpcoming,
  type TeamCycleSettings,
} from './plan.ts';

export type TickCounts = {
  /** Teams this run took (not the ones it found busy). */
  teams: number;
  started: number;
  closed: number;
  created: number;
  /** Issues moved out of a closing cycle. */
  rolledOver: number;
  /** Rows written to `cycle_day`. */
  days: number;
};

export type TickOptions = {
  /** Only these teams (a test, or the one team of a cycle completed by hand). */
  teamIds?: string[];
  log?: (line: string) => void;
};

const RETRIES = 3;
const RETRYABLE = new Set(['40P01', '40001']);
/** Moves a rebuilt window out of the way of the unique (team, starts_at) key while its neighbours move. */
const PARK_YEARS = 200;
/** Issues per UPDATE of a rollover (a statement has a bounded parameter list). */
const MOVE_CHUNK = 500;

const zero = (): TickCounts => ({
  teams: 0,
  started: 0,
  closed: 0,
  created: 0,
  rolledOver: 0,
  days: 0,
});
const add = (into: TickCounts, from: TickCounts) => {
  for (const key of Object.keys(into) as (keyof TickCounts)[]) into[key] += from[key];
};

type TeamSettingsRow = {
  id: string;
  workspaceId: string;
  key: string;
  timezone: string;
  cyclesEnabled: boolean;
  cycleWeeks: number;
  cycleStartWeekday: number;
  cycleStartMinute: number;
  cycleUpcoming: number;
  movingFrom: string | null;
};

const settingsOf = (t: TeamSettingsRow): TeamCycleSettings => ({
  timezone: t.timezone,
  weeks: t.cycleWeeks,
  startWeekday: t.cycleStartWeekday,
  startMinute: t.cycleStartMinute,
  enabled: t.cyclesEnabled,
  upcoming: t.cycleUpcoming,
});

const DAY_MS = 86_400_000;
const addDay = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The last local day a cycle has any time in. */
const lastDayOf = (c: Pick<CycleRow, 'endsAt' | 'timezone'>) =>
  localDay(new Date(c.endsAt.getTime() - 1), c.timezone);
const firstDayOf = (c: Pick<CycleRow, 'startsAt' | 'timezone'>) => localDay(c.startsAt, c.timezone);

/**
 * The last day a cycle's chart must have a row for at `now`: every day that has ended, and for a cycle that is closing
 * every day of it. A cycle that never started has no days. Null when there is nothing to record.
 */
function daysThrough(
  c: Pick<CycleRow, 'startsAt' | 'endsAt' | 'timezone' | 'startedAt'>,
  now: Date,
  closing: boolean,
): string | null {
  if (c.startedAt === null || c.startsAt.getTime() > now.getTime()) return null;
  const last = lastDayOf(c);
  if (closing) return last;
  const yesterday = addDay(localDay(now, c.timezone), -1);
  let through = last;
  if (yesterday < last) through = yesterday;
  return through >= firstDayOf(c) ? through : null;
}

type OpenCycle = Pick<
  CycleRow,
  'id' | 'number' | 'startsAt' | 'endsAt' | 'startedAt' | 'timezone'
> & { lastDay: string | null };

/** Whether recording is behind for a started cycle: it has days that ended and are not in `cycle_day` yet. */
function behindOnDays(c: OpenCycle, now: Date, closing: boolean): boolean {
  const through = daysThrough(c, now, closing);
  return through !== null && (c.lastDay === null || c.lastDay < through);
}

/**
 * The teams with something to do, in ONE query: every team that has cycles on or an unclosed cycle, with those cycles
 * (they are few: the partial index `cycle_team_open_idx`) and the last day each one has a row for. The planner decides
 * what is due, so a team the planner has nothing for costs no transaction.
 */
async function findDueTeams(orm: Orm, now: Date, teamIds: string[] | undefined): Promise<string[]> {
  const rows = await orm
    .select({
      teamId: team.id,
      enabled: team.cyclesEnabled,
      timezone: team.timezone,
      weeks: team.cycleWeeks,
      startWeekday: team.cycleStartWeekday,
      startMinute: team.cycleStartMinute,
      upcoming: team.cycleUpcoming,
      id: cycle.id,
      number: cycle.number,
      startsAt: cycle.startsAt,
      endsAt: cycle.endsAt,
      startedAt: cycle.startedAt,
      cycleTimezone: cycle.timezone,
      lastDay: sql<
        string | null
      >`(select max(d.day)::text from cycle_day d where d.cycle_id = ${cycle.id})`,
    })
    .from(team)
    .leftJoin(cycle, and(eq(cycle.teamId, team.id), isNull(cycle.completedAt)))
    .where(
      and(
        sql`(${team.cyclesEnabled} or ${cycle.id} is not null)`,
        // A team that is being moved in from another tool stands still: no start, close, rollover or new cycle.
        isNull(team.movingFrom),
        teamIds ? inArray(team.id, teamIds) : undefined,
      ),
    );

  const byTeam = new Map<
    string,
    { settings: TeamCycleSettings; cycles: (CycleLike & { open: OpenCycle })[] }
  >();
  for (const row of rows) {
    let entry = byTeam.get(row.teamId);
    if (!entry) {
      entry = {
        settings: {
          timezone: row.timezone,
          weeks: row.weeks,
          startWeekday: row.startWeekday,
          startMinute: row.startMinute,
          enabled: row.enabled,
          upcoming: row.upcoming,
        },
        cycles: [],
      };
      byTeam.set(row.teamId, entry);
    }
    if (row.id !== null && row.number !== null && row.startsAt && row.endsAt) {
      entry.cycles.push({
        id: row.id,
        number: row.number,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        startedAt: row.startedAt,
        completedAt: null,
        open: {
          id: row.id,
          number: row.number,
          startsAt: row.startsAt,
          endsAt: row.endsAt,
          startedAt: row.startedAt,
          timezone: row.cycleTimezone ?? row.timezone,
          lastDay: row.lastDay,
        },
      });
    }
  }

  const due: string[] = [];
  for (const [id, { settings, cycles }] of byTeam) {
    const plan = planCycles(settings, cycles, now);
    const planned =
      plan.start.length + plan.close.length + plan.create.length > 0 || plan.rebuildUpcoming;
    const closing = new Set(plan.close);
    const behind = cycles.some((c) => behindOnDays(c.open, now, closing.has(c.id)));
    if (planned || behind) due.push(id);
  }
  return due;
}

const eligibleToMove = (closingIds: string[]) =>
  and(
    inArray(issue.cycleId, closingIds),
    isNull(issue.archivedAt),
    isNull(issue.completedAt),
    isNull(issue.canceledAt),
  );

export type Aggregate = {
  scopeCount: number;
  scopePoints: number;
  completedCount: number;
  completedPoints: number;
};

/** What the chart and the completion event count: archived and canceled issues are not in the scope. */
export async function aggregate(tx: Tx, cycleIds: string[]): Promise<Map<string, Aggregate>> {
  const out = new Map<string, Aggregate>();
  if (cycleIds.length === 0) return out;
  const live = sql`${issue.archivedAt} is null and ${issue.canceledAt} is null`;
  const done = sql`${live} and ${issue.completedAt} is not null`;
  const rows = await tx
    .select({
      cycleId: issue.cycleId,
      scopeCount: sql<number>`(count(*) filter (where ${live}))::int`,
      scopePoints: sql<number>`(coalesce(sum(${issue.estimate}) filter (where ${live}), 0))::int`,
      completedCount: sql<number>`(count(*) filter (where ${done}))::int`,
      completedPoints: sql<number>`(coalesce(sum(${issue.estimate}) filter (where ${done}), 0))::int`,
    })
    .from(issue)
    .where(inArray(issue.cycleId, cycleIds))
    .groupBy(issue.cycleId);
  for (const row of rows) {
    if (row.cycleId) out.set(row.cycleId, row);
  }
  return out;
}

/** One pass over a team inside its transaction. Returns whether it changed anything (a second pass may be needed). */
async function passOverTeam(
  tx: Tx,
  t: TeamSettingsRow,
  now: Date,
  counts: TickCounts,
  early?: string,
): Promise<boolean> {
  const settings = settingsOf(t);
  const open = await tx
    .select()
    .from(cycle)
    .where(and(eq(cycle.teamId, t.id), isNull(cycle.completedAt)))
    .orderBy(asc(cycle.number));
  // A cycle completed by hand ends now, and the cycle that follows it starts now (it keeps its own end). The rows are
  // only changed in memory here: they are written below, after every issue row is locked.
  const endedEarly = early ? open.find((c) => c.id === early) : undefined;
  const startedEarly = endedEarly
    ? open
        .filter(
          (c) => c.id !== endedEarly.id && c.startsAt.getTime() >= endedEarly.endsAt.getTime(),
        )
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0]
    : undefined;
  // (A cycle whose end has already passed is closed by the plan as it is; completing never makes a cycle last longer.)
  const cutShort = endedEarly !== undefined && endedEarly.endsAt.getTime() > now.getTime();
  if (cutShort) {
    endedEarly.endsAt = now;
    if (startedEarly) startedEarly.startsAt = now;
  }
  const likes: CycleLike[] = open.map((c) => ({ ...c, completedAt: null }));
  const plan: CyclePlan = planCycles(settings, likes, now);
  const closingIds = plan.close;
  const closingSet = new Set(closingIds);

  // The days that are due: the active cycle's ended days, and every day of a cycle that closes now.
  const recorded = await tx
    .select({ cycleId: cycleDay.cycleId, day: sql<string>`max(${cycleDay.day})::text` })
    .from(cycleDay)
    .where(
      inArray(
        cycleDay.cycleId,
        open.map((c) => c.id),
      ),
    )
    .groupBy(cycleDay.cycleId);
  const lastRecorded = new Map(recorded.map((r) => [r.cycleId, r.day]));
  const dayWork = open
    .map((c) => ({ c, through: daysThrough(c, now, closingSet.has(c.id)) }))
    .filter((w): w is { c: CycleRow; through: string } => {
      if (w.through === null) return false;
      const last = lastRecorded.get(w.c.id);
      return last === undefined || last < w.through;
    });

  const nothingToPlan =
    plan.start.length + plan.close.length + plan.create.length === 0 && !plan.rebuildUpcoming;
  if (nothingToPlan && dayWork.length === 0) return false;

  // 1. Issue rows of the closing cycles, by id; then the closing cycle rows, by number; then the issues again.
  let movers: IssueRow[] = [];
  if (closingIds.length > 0) {
    await tx
      .select({ id: issue.id })
      .from(issue)
      .where(eligibleToMove(closingIds))
      .orderBy(asc(issue.id))
      .for('no key update');
    await tx
      .select({ id: cycle.id })
      .from(cycle)
      .where(inArray(cycle.id, closingIds))
      .orderBy(asc(cycle.number))
      .for('no key update');
    movers = await tx
      .select()
      .from(issue)
      .where(eligibleToMove(closingIds))
      .orderBy(asc(issue.id))
      .for('no key update');
  }

  // 2. What the charts and the completion events say, read before anything moves.
  const figures = await aggregate(tx, [
    ...closingIds,
    ...dayWork.map((w) => w.c.id).filter((id) => !closingSet.has(id)),
  ]);
  const none: Aggregate = { scopeCount: 0, scopePoints: 0, completedCount: 0, completedPoints: 0 };
  for (const { c, through } of dayWork) {
    const last = lastRecorded.get(c.id);
    const first = last === undefined ? firstDayOf(c) : addDay(last, 1);
    const fig = figures.get(c.id) ?? none;
    const days: (typeof cycleDay.$inferInsert)[] = [];
    for (let day = first; day <= through; day = addDay(day, 1)) {
      days.push({ workspaceId: t.workspaceId, teamId: t.id, cycleId: c.id, day, ...fig });
    }
    if (days.length > 0) {
      const written = await tx.insert(cycleDay).values(days).onConflictDoNothing().returning({
        day: cycleDay.day,
      });
      counts.days += written.length;
    }
  }

  // 3. The two rows of a cycle completed by hand; then the windows of the cycles that have not started follow the
  // settings (rows move in place, none is removed).
  if (cutShort) {
    await tx.update(cycle).set({ endsAt: endedEarly.endsAt }).where(eq(cycle.id, endedEarly.id));
    if (startedEarly) {
      await tx.update(cycle).set({ startsAt: now }).where(eq(cycle.id, startedEarly.id));
    }
  }
  const future = open
    .filter((c) => !closingSet.has(c.id) && c.startsAt.getTime() > now.getTime())
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  if (plan.rebuildUpcoming) {
    const windows = rebuiltUpcoming(settings, likes, now);
    const moves = future.flatMap((c, i) => {
      const w = windows[i];
      return w ? [{ c, w }] : [];
    });
    for (const { c } of moves) {
      await tx
        .update(cycle)
        .set({
          startsAt: sql`${cycle.startsAt} + make_interval(years => ${PARK_YEARS})`,
          endsAt: sql`${cycle.endsAt} + make_interval(years => ${PARK_YEARS})`,
        })
        .where(eq(cycle.id, c.id));
    }
    for (const { c, w } of moves) {
      await tx
        .update(cycle)
        .set({ startsAt: w.startsAt, endsAt: w.endsAt, timezone: t.timezone })
        .where(eq(cycle.id, c.id));
      c.startsAt = w.startsAt;
      c.endsAt = w.endsAt;
    }
  }

  // 4. New cycles.
  let created: CycleRow[] = [];
  if (plan.create.length > 0) {
    const [top] = await tx
      .select({ n: sql<number>`coalesce(max(${cycle.number}), 0)::int` })
      .from(cycle)
      .where(eq(cycle.teamId, t.id));
    created = await tx
      .insert(cycle)
      .values(
        plan.create.map((w, i) => ({
          workspaceId: t.workspaceId,
          teamId: t.id,
          number: (top?.n ?? 0) + i + 1,
          startsAt: w.startsAt,
          endsAt: w.endsAt,
          timezone: t.timezone,
        })),
      )
      .returning();
    counts.created += created.length;
  }

  // 5. Where the unfinished issues go: the cycle that runs now, else the first one to come, else nowhere (cycles off).
  const survivors = [...open.filter((c) => !closingSet.has(c.id)), ...created];
  const running = survivors
    .filter((c) => c.startsAt.getTime() <= now.getTime())
    .sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime())[0];
  const coming = survivors
    .filter((c) => c.startsAt.getTime() > now.getTime())
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0];
  const target = settings.enabled ? (running ?? coming ?? null) : null;

  // 6. Move the issues, as the system, and write their history and events.
  const actor: SystemActor = { workspaceId: t.workspaceId, memberId: null, client: 'system' };
  const movedFrom = new Map<string, number>();
  const afterById = new Map<string, IssueRow>();
  for (let from = 0; from < movers.length; from += MOVE_CHUNK) {
    const ids = movers.slice(from, from + MOVE_CHUNK).map((row) => row.id);
    const updated = await tx
      .update(issue)
      .set({ cycleId: target?.id ?? null, updatedAt: sql`clock_timestamp()` })
      .where(inArray(issue.id, ids))
      .returning();
    for (const row of updated) afterById.set(row.id, row);
  }
  const moved: { before: IssueRow; after: IssueRow }[] = [];
  for (const before of movers) {
    const after = afterById.get(before.id);
    if (!after) continue;
    moved.push({ before, after });
    if (before.cycleId) movedFrom.set(before.cycleId, (movedFrom.get(before.cycleId) ?? 0) + 1);
  }
  await recordIssueUpdates(tx, actor, moved);
  counts.rolledOver += moved.length;

  // 7. Close, then start.
  const byId = new Map(open.map((c) => [c.id, c]));
  for (const id of closingIds) {
    const c = byId.get(id);
    if (!c) continue;
    await tx.update(cycle).set({ completedAt: now }).where(eq(cycle.id, id));
    const fig = figures.get(id) ?? none;
    await recordCycleEvent(tx, 'completed', c, {
      teamKey: t.key,
      completedCount: fig.completedCount,
      rolledOverCount: movedFrom.get(id) ?? 0,
      scopeCount: fig.scopeCount,
    });
    counts.closed += 1;
  }
  const toStart = [
    ...plan.start.flatMap((id) => {
      const c = byId.get(id);
      return c ? [c] : [];
    }),
    ...created.filter((c) => c.startsAt.getTime() <= now.getTime()),
  ];
  for (const c of toStart) {
    await tx.update(cycle).set({ startedAt: now }).where(eq(cycle.id, c.id));
    await recordCycleEvent(tx, 'started', c, { teamKey: t.key });
    counts.started += 1;
  }
  return true;
}

/** The team row of a team that is due, locked, or undefined when another transaction holds it. */
async function lockTeam(
  tx: Tx,
  teamId: string,
  skipLocked: boolean,
): Promise<TeamSettingsRow | undefined> {
  const [row] = await tx
    .select({
      id: team.id,
      workspaceId: team.workspaceId,
      key: team.key,
      timezone: team.timezone,
      cyclesEnabled: team.cyclesEnabled,
      cycleWeeks: team.cycleWeeks,
      cycleStartWeekday: team.cycleStartWeekday,
      cycleStartMinute: team.cycleStartMinute,
      cycleUpcoming: team.cycleUpcoming,
      movingFrom: team.movingFrom,
    })
    .from(team)
    .where(eq(team.id, teamId))
    .for('no key update', skipLocked ? { skipLocked: true } : undefined);
  return row;
}

/**
 * Runs the passes for one team in the transaction `tx` (the caller owns it). Two passes at most: the second only sees
 * work a rebuild of the windows has just made due. Returns null when the team is held by someone else.
 */
export async function tickTeam(tx: Tx, teamId: string, now: Date): Promise<TickCounts | null> {
  const t = await lockTeam(tx, teamId, true);
  if (!t) return null;
  // Held after the list of due teams was made: skipped here, under the lock, like a team another transaction holds. The
  // first tick after the hold ends finds it due again and catches up.
  if (t.movingFrom !== null) return null;
  const counts = zero();
  counts.teams = 1;
  for (let pass = 0; pass < 2; pass++) {
    if (!(await passOverTeam(tx, t, now, counts))) break;
  }
  return counts;
}

/**
 * Applies the plan of every team that is due at `now`. A team's transaction that loses a deadlock or fails to serialize
 * is run again (three tries); one that still fails, or fails otherwise, is logged by name and SQLSTATE and left for the
 * next run, and the other teams go on. Running it again at the same instant changes nothing.
 */
export async function tickCycles(orm: Orm, now: Date, opts: TickOptions = {}): Promise<TickCounts> {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const total = zero();
  const due = await findDueTeams(orm, now, opts.teamIds);
  for (const teamId of due) {
    for (let attempt = 1; attempt <= RETRIES; attempt++) {
      try {
        const counts = await orm.transaction((tx) => tickTeam(tx, teamId, now));
        if (counts) add(total, counts);
        break;
      } catch (error) {
        const { code } = databaseErrorInfo(error);
        if (code && RETRYABLE.has(code) && attempt < RETRIES) {
          log(
            `cycles: a team's transaction was run again (SQLSTATE ${code}, try ${attempt} of ${RETRIES})`,
          );
          continue;
        }
        const what = error instanceof Error ? error.name : 'unknown';
        log(
          `cycles: a team was left for the next run (${what}${code ? ` ${code}` : ''}, try ${attempt} of ${RETRIES})`,
        );
        break;
      }
    }
  }
  return total;
}

/**
 * Completes an active cycle by hand: it ends now, the next one starts now, and the unfinished issues move to it, by the
 * same pass the scheduler makes (the same lock order, the same move and history code). It waits for the team row instead
 * of skipping the team. `team_moving` when the team is held for an import (nothing is written). `not_active` when the cycle is not running (not started, or already completed: the second of two
 * completions, or one that lost the race to the scheduler).
 */
export async function completeCycleEarly(
  tx: Tx,
  teamId: string,
  cycleId: string,
  now: Date,
): Promise<
  | { status: 'done'; counts: TickCounts; number: number }
  | { status: 'not_active' }
  | { status: 'team_moving' }
> {
  const t = await lockTeam(tx, teamId, false);
  if (!t) return { status: 'not_active' };
  if (t.movingFrom !== null) return { status: 'team_moving' };
  const [c] = await tx
    .select()
    .from(cycle)
    .where(and(eq(cycle.id, cycleId), eq(cycle.teamId, teamId)));
  if (!c || c.completedAt !== null || c.startedAt === null) return { status: 'not_active' };
  // A cycle never ends before it began, whatever the clock of this process says.
  const at = now.getTime() > c.startsAt.getTime() ? now : new Date(c.startsAt.getTime() + 1);
  const counts = zero();
  counts.teams = 1;
  if (await passOverTeam(tx, t, at, counts, cycleId)) {
    if (await passOverTeam(tx, t, at, counts)) await passOverTeam(tx, t, at, counts);
  }
  return { status: 'done', counts, number: c.number };
}
