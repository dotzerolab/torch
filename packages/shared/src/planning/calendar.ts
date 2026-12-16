// Pure cycle calendar. No Node import: this file reaches the browser bundle. Dates are computed in the team's IANA
// zone with `Intl.DateTimeFormat`; a cycle is a whole number of wall-clock weeks, so a week across a DST change lasts
// 167 or 169 hours.

export type CycleSettings = {
  timezone: string;
  /** Length in weeks, 1-8. */
  weeks: number;
  /** ISO weekday, 1 = Monday .. 7 = Sunday. */
  startWeekday: number;
  /** Minute of the day the first cycle starts, 0-1439. */
  startMinute: number;
};

export type WallTime = { year: number; month: number; day: number; minute: number };

const MS_MINUTE = 60_000;
const MS_DAY = 86_400_000;

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();
const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function offsetFormatter(timezone: string): Intl.DateTimeFormat {
  let f = offsetFormatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' });
    offsetFormatters.set(timezone, f);
  }
  return f;
}

function dayFormatter(timezone: string): Intl.DateTimeFormat {
  let f = dayFormatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    dayFormatters.set(timezone, f);
  }
  return f;
}

/** Offset of the zone from UTC at an instant, in milliseconds (positive east of Greenwich). */
function offsetAt(instantMs: number, timezone: string): number {
  const part = offsetFormatter(timezone)
    .formatToParts(new Date(instantMs))
    .find((p) => p.type === 'timeZoneName')?.value;
  if (!part || part === 'GMT') return 0;
  const m = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(part);
  if (!m) throw new RangeError(`Unreadable offset "${part}" for ${timezone}`);
  const sign = m[1] === '-' ? -1 : 1;
  return sign * ((Number(m[2]) * 60 + Number(m[3])) * MS_MINUTE + Number(m[4] ?? 0) * 1000);
}

export function wallOf(
  instant: Date,
  timezone: string,
): { year: number; month: number; day: number; minute: number } {
  const parts = dayFormatter(timezone).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    minute: get('hour') * 60 + get('minute'),
  };
}

export function isValidTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone === '') return false;
  // Newer engines also accept "+01:00" as a zone; a team's zone is an IANA name.
  if (/^[+-]/.test(timezone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The instant a wall-clock time happens in a zone. A time inside a DST gap (it never happens) moves forward by the
 * gap; a time inside a fold (it happens twice) takes the first occurrence.
 */
export function wallToInstant(wall: WallTime, timezone: string): Date {
  const utcGuess = Date.UTC(wall.year, wall.month - 1, wall.day, 0, wall.minute);
  const before = offsetAt(utcGuess - MS_DAY, timezone);
  const after = offsetAt(utcGuess + MS_DAY, timezone);
  const candidates = before === after ? [before] : [before, after];
  const survivors: number[] = [];
  for (const offset of candidates) {
    const t = utcGuess - offset;
    if (offsetAt(t, timezone) === offset) survivors.push(t);
  }
  if (survivors.length > 0) return new Date(Math.min(...survivors));
  return new Date(utcGuess - before);
}

/** The calendar day ('YYYY-MM-DD') of an instant in a zone. */
export function localDay(instant: Date, timezone: string): string {
  const w = wallOf(instant, timezone);
  return `${String(w.year).padStart(4, '0')}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
}

function isoWeekday(year: number, month: number, day: number): number {
  const d = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return d === 0 ? 7 : d;
}

function addDays(wall: { year: number; month: number; day: number }, days: number) {
  const d = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** The first configured weekday and minute at or after `notBefore`; `notBefore` itself when it is exactly that instant. */
export function firstCycleStart(settings: CycleSettings, notBefore: Date): Date {
  const { timezone, startWeekday, startMinute } = settings;
  const today = wallOf(notBefore, timezone);
  const ahead = (startWeekday - isoWeekday(today.year, today.month, today.day) + 7) % 7;
  const day = addDays(today, ahead);
  const candidate = wallToInstant({ ...day, minute: startMinute }, timezone);
  if (candidate.getTime() >= notBefore.getTime()) return candidate;
  return wallToInstant({ ...addDays(day, 7), minute: startMinute }, timezone);
}

/**
 * The wall minute a chain of cycles keeps. A start that is the configured time (even one a DST gap moved forward) keeps
 * the configured minute, so the next boundary does not drift; any other start (a chain rebuilt from an older setting)
 * keeps the wall minute it has.
 */
function nominalMinute(start: Date, settings: CycleSettings): number {
  const wall = wallOf(start, settings.timezone);
  const configured = wallToInstant(
    { year: wall.year, month: wall.month, day: wall.day, minute: settings.startMinute },
    settings.timezone,
  );
  return configured.getTime() === start.getTime() ? settings.startMinute : wall.minute;
}

function endFrom(start: Date, settings: CycleSettings, minute: number): Date {
  const wall = wallOf(start, settings.timezone);
  const day = addDays(wall, settings.weeks * 7);
  return wallToInstant({ ...day, minute }, settings.timezone);
}

/** The end of a cycle: the start's wall time plus `weeks * 7` wall days. */
export function cycleEnd(start: Date, settings: CycleSettings): Date {
  return endFrom(start, settings, nominalMinute(start, settings));
}

/** `count` contiguous windows; the first starts at `from`, each next one starts at the end of the one before. */
export function cycleWindows(
  settings: CycleSettings,
  from: Date,
  count: number,
): { startsAt: Date; endsAt: Date }[] {
  const windows: { startsAt: Date; endsAt: Date }[] = [];
  const minute = nominalMinute(from, settings);
  let startsAt = from;
  for (let i = 0; i < count; i++) {
    const endsAt = endFrom(startsAt, settings, minute);
    windows.push({ startsAt, endsAt });
    startsAt = endsAt;
  }
  return windows;
}
