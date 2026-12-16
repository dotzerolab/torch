// The period of the handoff report, computed in the caller's time zone. No Node import: the web shows the same range.
// A week runs from Monday 00:00 to the next Monday 00:00 on the wall clock, so it lasts 167 hours across the spring
// change and 169 across the autumn one. `until` is where the range ends, not included.
import { isValidTimezone, localDay, wallOf, wallToInstant } from './planning/calendar.ts';

export type PeriodSpec =
  | { period: 'last_week' | 'this_week' | 'days'; days?: number | undefined }
  | { from: string; until: string };

export type ResolvedPeriod = { from: Date; until: Date };

export const MAX_REPORT_DAYS = 366;

const INVALID = { error: 'invalid_range' } as const;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

type Day = { year: number; month: number; day: number };

/** A real calendar day written `YYYY-MM-DD`, or null. */
function parseDay(value: string): Day | null {
  const match = DAY_RE.exec(value);
  if (!match) return null;
  const day = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  const check = new Date(Date.UTC(day.year, day.month - 1, day.day));
  const real =
    check.getUTCFullYear() === day.year &&
    check.getUTCMonth() === day.month - 1 &&
    check.getUTCDate() === day.day;
  return real ? day : null;
}

const addDays = (day: Day, days: number): Day => {
  const d = new Date(Date.UTC(day.year, day.month - 1, day.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
};

const dayNumber = (day: Day) => Math.round(Date.UTC(day.year, day.month - 1, day.day) / 86_400_000);

/** ISO weekday: 1 = Monday .. 7 = Sunday. */
const weekday = (day: Day) => {
  const d = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
  return d === 0 ? 7 : d;
};

const startOf = (day: Day, timeZone: string) => wallToInstant({ ...day, minute: 0 }, timeZone);

/**
 * The range a report covers: `last_week` and `this_week` (Monday to Monday), `days` (the last N days: the same local
 * time N days ago up to `now`, N from 1 to 366), or `from`..`until` (local dates, `until` included, at most 366 days
 * and `from` not after `until`). An unknown zone is read as UTC.
 */
export function resolvePeriod(
  spec: PeriodSpec,
  now: Date,
  timeZone: string,
): ResolvedPeriod | typeof INVALID {
  const zone = isValidTimezone(timeZone) ? timeZone : 'UTC';
  if ('from' in spec) {
    const from = parseDay(spec.from);
    const until = parseDay(spec.until);
    if (!from || !until) return INVALID;
    const length = dayNumber(until) - dayNumber(from) + 1;
    if (length < 1 || length > MAX_REPORT_DAYS) return INVALID;
    return { from: startOf(from, zone), until: startOf(addDays(until, 1), zone) };
  }
  if (spec.period === 'days') {
    const days = spec.days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_REPORT_DAYS) {
      return INVALID;
    }
    const wall = wallOf(now, zone);
    return {
      from: wallToInstant({ ...addDays(wall, -days), minute: wall.minute }, zone),
      until: now,
    };
  }
  const today = parseDay(localDay(now, zone));
  if (!today) return INVALID;
  const monday = addDays(today, 1 - weekday(today));
  const first = spec.period === 'last_week' ? addDays(monday, -7) : monday;
  return { from: startOf(first, zone), until: startOf(addDays(first, 7), zone) };
}
