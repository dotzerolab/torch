import { describe, expect, it } from 'vitest';
import {
  type CycleSettings,
  cycleEnd,
  cycleWindows,
  firstCycleStart,
  isValidTimezone,
  localDay,
  wallToInstant,
} from './calendar.ts';

// Expected instants are literals read once with `TZ=<zone> date` (wall time to UTC); the code under test never computes them.
const iso = (d: Date) => d.toISOString().replace('.000Z', 'Z');

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`no item at ${index}`);
  return item;
}

function settings(timezone: string, weeks = 1, startWeekday = 1, startMinute = 0): CycleSettings {
  return { timezone, weeks, startWeekday, startMinute };
}

/** The window whose start is the wall time `day` 00:00 (a Monday) in the zone, built from that exact instant. */
function windowAt(tz: string, startUtc: string, weeks = 1) {
  return at(cycleWindows(settings(tz, weeks), new Date(startUtc), 1), 0);
}

describe('isValidTimezone', () => {
  it('accepts IANA names and rejects the rest', () => {
    expect(isValidTimezone('Europe/Rome')).toBe(true);
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('Mars/Base')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
    expect(isValidTimezone('+01:00')).toBe(false);
  });
});

describe('cycle windows across DST', () => {
  it('Europe/Rome, spring forward: 167 hours', () => {
    const w = windowAt('Europe/Rome', '2027-03-21T23:00:00Z');
    expect(iso(w.startsAt)).toBe('2027-03-21T23:00:00Z');
    expect(iso(w.endsAt)).toBe('2027-03-28T22:00:00Z');
    expect((w.endsAt.getTime() - w.startsAt.getTime()) / 3_600_000).toBe(167);
  });

  it('Europe/Rome, fall back: 169 hours', () => {
    const w = windowAt('Europe/Rome', '2027-10-24T22:00:00Z');
    expect(iso(w.endsAt)).toBe('2027-10-31T23:00:00Z');
    expect((w.endsAt.getTime() - w.startsAt.getTime()) / 3_600_000).toBe(169);
  });

  it('America/New_York, spring forward', () => {
    const w = windowAt('America/New_York', '2027-03-08T05:00:00Z');
    expect(iso(w.endsAt)).toBe('2027-03-15T04:00:00Z');
  });

  it('Asia/Kolkata has no DST: every week is 168 hours and Monday 00:00 is the previous day 18:30Z', () => {
    const rome = settings('Asia/Kolkata');
    const first = firstCycleStart(rome, new Date('2027-03-20T00:00:00Z'));
    expect(iso(first)).toBe('2027-03-21T18:30:00Z');
    const windows = cycleWindows(rome, first, 4);
    expect(iso(at(windows, 0).endsAt)).toBe('2027-03-28T18:30:00Z');
    for (const w of windows)
      expect(w.endsAt.getTime() - w.startsAt.getTime()).toBe(168 * 3_600_000);
  });

  it('Pacific/Chatham (+12:45/+13:45): the end is the same wall time as the start', () => {
    const down = windowAt('Pacific/Chatham', '2027-03-28T10:15:00Z'); // Mon 03-29 00:00 +13:45
    expect(iso(down.endsAt)).toBe('2027-04-04T11:15:00Z'); // Mon 04-05 00:00 +12:45
    const up = windowAt('Pacific/Chatham', '2027-09-19T11:15:00Z'); // Mon 09-20 00:00 +12:45
    expect(iso(up.endsAt)).toBe('2027-09-26T10:15:00Z'); // Mon 09-27 00:00 +13:45
  });

  it('Australia/Lord_Howe (30-minute DST): the end is the same wall time as the start', () => {
    const w = windowAt('Australia/Lord_Howe', '2027-03-28T13:00:00Z'); // Mon 03-29 00:00 +11:00
    expect(iso(w.endsAt)).toBe('2027-04-04T13:30:00Z'); // Mon 04-05 00:00 +10:30
  });

  it('Pacific/Auckland: end of DST in April and start of DST in September', () => {
    const april = windowAt('Pacific/Auckland', '2027-03-28T11:00:00Z'); // Mon 03-29 00:00 NZDT
    expect(iso(april.endsAt)).toBe('2027-04-04T12:00:00Z');
    expect((april.endsAt.getTime() - april.startsAt.getTime()) / 3_600_000).toBe(169);
    const september = windowAt('Pacific/Auckland', '2027-09-19T12:00:00Z'); // Mon 09-20 00:00 NZST
    expect(iso(september.endsAt)).toBe('2027-09-26T11:00:00Z');
    expect((september.endsAt.getTime() - september.startsAt.getTime()) / 3_600_000).toBe(167);
  });

  it('a three-week window across the March change in Rome is 503 hours', () => {
    const w = windowAt('Europe/Rome', '2027-03-14T23:00:00Z', 3); // Mon 03-15 00:00 CET
    expect(iso(w.endsAt)).toBe('2027-04-04T22:00:00Z'); // Mon 04-05 00:00 CEST
    expect((w.endsAt.getTime() - w.startsAt.getTime()) / 3_600_000).toBe(503);
  });
});

describe('wallToInstant', () => {
  it('moves a wall time inside a DST gap forward by the gap', () => {
    // Rome 2027-03-28 02:30 does not exist; 03:30 CEST is 01:30Z.
    const t = wallToInstant({ year: 2027, month: 3, day: 28, minute: 150 }, 'Europe/Rome');
    expect(iso(t)).toBe('2027-03-28T01:30:00Z');
  });

  it('takes the first occurrence of a wall time in a fold', () => {
    // Rome 2027-10-31 02:30 happens twice; the first one is CEST (+02:00), 00:30Z.
    const t = wallToInstant({ year: 2027, month: 10, day: 31, minute: 150 }, 'Europe/Rome');
    expect(iso(t)).toBe('2027-10-31T00:30:00Z');
  });

  it('reads an ordinary wall time', () => {
    expect(iso(wallToInstant({ year: 2027, month: 1, day: 4, minute: 0 }, 'Europe/Rome'))).toBe(
      '2027-01-03T23:00:00Z',
    );
    expect(iso(wallToInstant({ year: 2027, month: 7, day: 5, minute: 90 }, 'UTC'))).toBe(
      '2027-07-05T01:30:00Z',
    );
  });

  const ZONES = [
    'Europe/Rome',
    'America/New_York',
    'America/Los_Angeles',
    'Asia/Kolkata',
    'Pacific/Chatham',
    'Australia/Lord_Howe',
    'Pacific/Auckland',
    'UTC',
  ];

  function wallMinute(t: Date, tz: string): number {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(t);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return get('hour') * 60 + get('minute');
  }

  it('round-trips every local day of 2027 at minutes 0 and 150, unless the wall time is in a gap', () => {
    let moved = 0;
    for (const tz of ZONES) {
      for (let dayOfYear = 0; dayOfYear < 365; dayOfYear++) {
        const date = new Date(Date.UTC(2027, 0, 1 + dayOfYear));
        const wall = {
          year: date.getUTCFullYear(),
          month: date.getUTCMonth() + 1,
          day: date.getUTCDate(),
        };
        const label = date.toISOString().slice(0, 10);
        for (const minute of [0, 150]) {
          const t = wallToInstant({ ...wall, minute }, tz);
          expect(localDay(t, tz), `${tz} ${label} minute ${minute}`).toBe(label);
          if (wallMinute(t, tz) !== minute) moved++;
        }
      }
    }
    // Only a gap moves a wall time: the five zones that change at 02:xx or near it lose one wall time each, never more.
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThanOrEqual(ZONES.length * 2);
  });
});

describe('localDay', () => {
  it('reads the calendar day in the zone', () => {
    expect(localDay(new Date('2027-03-21T23:00:00Z'), 'Europe/Rome')).toBe('2027-03-22');
    expect(localDay(new Date('2027-03-21T23:00:00Z'), 'America/New_York')).toBe('2027-03-21');
    expect(localDay(new Date('2027-03-21T18:30:00Z'), 'Asia/Kolkata')).toBe('2027-03-22');
  });
});

describe('firstCycleStart', () => {
  it('returns notBefore itself when it is exactly the configured instant', () => {
    const at = new Date('2027-03-21T23:00:00Z'); // Mon 2027-03-22 00:00 in Rome
    expect(iso(firstCycleStart(settings('Europe/Rome'), at))).toBe('2027-03-21T23:00:00Z');
  });

  it('returns the next configured weekday and minute otherwise', () => {
    // Wed 2027-03-24 10:00Z; next Monday 00:00 Rome (CEST not yet: 03-29 is Monday after the change) is 2027-03-28T22:00Z.
    const t = firstCycleStart(settings('Europe/Rome'), new Date('2027-03-24T10:00:00Z'));
    expect(iso(t)).toBe('2027-03-28T22:00:00Z');
  });

  it('skips to next week when the configured minute of the day has already passed', () => {
    // Mon 2027-03-22 00:00:01 Rome.
    const t = firstCycleStart(settings('Europe/Rome'), new Date('2027-03-21T23:00:01Z'));
    expect(iso(t)).toBe('2027-03-28T22:00:00Z');
  });

  it('honours the weekday and the start minute (Wednesday 09:30 in New York)', () => {
    const t = firstCycleStart(
      settings('America/New_York', 2, 3, 570),
      new Date('2027-03-08T00:00:00Z'),
    );
    // Wed 2027-03-10 09:30 EST... the change happened 03-14 so still EST (-5): 14:30Z.
    expect(iso(t)).toBe('2027-03-10T14:30:00Z');
  });
});

describe('cycleEnd and cycleWindows', () => {
  it('cycleEnd adds whole wall weeks', () => {
    expect(iso(cycleEnd(new Date('2027-03-21T23:00:00Z'), settings('Europe/Rome', 2)))).toBe(
      '2027-04-04T22:00:00Z',
    );
  });

  it('keeps the configured wall time after a start that was moved by a gap', () => {
    // Weekday Sunday 02:30 in Rome: the 2027-03-28 start lands at 03:30 CEST (01:30Z); the next start is 02:30 again.
    const s = settings('Europe/Rome', 1, 7, 150);
    const windows = cycleWindows(s, new Date('2027-03-28T01:30:00Z'), 2);
    expect(iso(at(windows, 0).endsAt)).toBe('2027-04-04T00:30:00Z'); // Sun 04-04 02:30 CEST
    expect(iso(at(windows, 1).endsAt)).toBe('2027-04-11T00:30:00Z');
  });

  it('is contiguous for 8 zones across 2027, with no overlap', () => {
    const zones = [
      'Europe/Rome',
      'America/New_York',
      'America/Los_Angeles',
      'Asia/Kolkata',
      'Pacific/Chatham',
      'Australia/Lord_Howe',
      'Pacific/Auckland',
      'UTC',
    ];
    for (const tz of zones) {
      for (const weeks of [1, 2, 3]) {
        const s = settings(tz, weeks, 1, 0);
        const windows = cycleWindows(s, firstCycleStart(s, new Date('2027-01-01T00:00:00Z')), 26);
        for (let i = 0; i < windows.length - 1; i++) {
          expect(at(windows, i).endsAt.getTime()).toBe(at(windows, i + 1).startsAt.getTime());
          expect(at(windows, i).endsAt.getTime()).toBeGreaterThan(
            at(windows, i).startsAt.getTime(),
          );
        }
      }
    }
  });

  it('returns no windows for a count of zero', () => {
    expect(cycleWindows(settings('UTC'), new Date('2027-01-04T00:00:00Z'), 0)).toEqual([]);
  });
});
