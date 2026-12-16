import { describe, expect, it } from 'vitest';
import { resolvePeriod } from './handoff-period.ts';

const iso = (period: ReturnType<typeof resolvePeriod>) =>
  'error' in period
    ? period
    : { from: period.from.toISOString(), until: period.until.toISOString() };
const hours = (period: ReturnType<typeof resolvePeriod>) =>
  'error' in period ? Number.NaN : (period.until.getTime() - period.from.getTime()) / 3_600_000;
const week = (period: 'last_week' | 'this_week') => ({ period }) as const;

describe('resolvePeriod', () => {
  // 2026-12-14 is a Monday. In Rome (UTC+1 in winter) it is 00:30 there at 23:30 UTC on the Sunday.
  const mondayJustAfterMidnightInRome = new Date('2026-12-13T23:30:00Z');

  it('last_week for a person in Europe/Rome on Monday 00:30 local is the week that just ended', () => {
    expect(
      iso(resolvePeriod(week('last_week'), mondayJustAfterMidnightInRome, 'Europe/Rome')),
    ).toEqual({
      from: '2026-12-06T23:00:00.000Z',
      until: '2026-12-13T23:00:00.000Z',
    });
  });

  it('the same instant for a person in America/Los_Angeles is still the previous week', () => {
    // There it is Sunday 15:30: the week of Monday 7 December is still running, so last week began on 30 November.
    expect(
      iso(resolvePeriod(week('last_week'), mondayJustAfterMidnightInRome, 'America/Los_Angeles')),
    ).toEqual({ from: '2026-11-30T08:00:00.000Z', until: '2026-12-07T08:00:00.000Z' });
  });

  it('this_week runs from this Monday 00:00 to next Monday 00:00 in the zone', () => {
    expect(
      iso(resolvePeriod(week('this_week'), mondayJustAfterMidnightInRome, 'Europe/Rome')),
    ).toEqual({
      from: '2026-12-13T23:00:00.000Z',
      until: '2026-12-20T23:00:00.000Z',
    });
    // On a Sunday evening the week is still the one that started six days ago.
    expect(
      iso(resolvePeriod(week('this_week'), new Date('2026-12-13T20:00:00Z'), 'Europe/Rome')),
    ).toEqual({ from: '2026-12-06T23:00:00.000Z', until: '2026-12-13T23:00:00.000Z' });
  });

  it('a week containing the spring DST change is 167 hours, containing the autumn change 169, and still Monday to Monday', () => {
    // Rome moves clocks on Sunday 29 March and Sunday 25 October 2026.
    const spring = resolvePeriod(
      week('last_week'),
      new Date('2026-03-31T10:00:00Z'),
      'Europe/Rome',
    );
    expect(hours(spring)).toBe(167);
    expect(iso(spring)).toEqual({
      from: '2026-03-22T23:00:00.000Z',
      until: '2026-03-29T22:00:00.000Z',
    });
    const autumn = resolvePeriod(
      week('last_week'),
      new Date('2026-10-27T10:00:00Z'),
      'Europe/Rome',
    );
    expect(hours(autumn)).toBe(169);
    expect(iso(autumn)).toEqual({
      from: '2026-10-18T22:00:00.000Z',
      until: '2026-10-25T23:00:00.000Z',
    });
  });

  it('days=7 ends now and starts at the same local time 7 days earlier across a DST change', () => {
    // Monday 30 March 12:00 in Rome (CEST) -> Monday 23 March 12:00 (CET, one hour earlier on the UTC clock).
    const now = new Date('2026-03-30T10:00:00Z');
    const period = resolvePeriod({ period: 'days', days: 7 }, now, 'Europe/Rome');
    expect(iso(period)).toEqual({ from: '2026-03-23T11:00:00.000Z', until: now.toISOString() });
    expect(hours(period)).toBe(167);
  });

  it('days must be a whole number from 1 to 366', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    for (const days of [0, -1, 367, 1.5, Number.NaN, undefined]) {
      expect(resolvePeriod({ period: 'days', days }, now, 'UTC')).toEqual({
        error: 'invalid_range',
      });
    }
    expect('error' in resolvePeriod({ period: 'days', days: 1 }, now, 'UTC')).toBe(false);
    expect('error' in resolvePeriod({ period: 'days', days: 366 }, now, 'UTC')).toBe(false);
  });

  it('from and until are local dates, until included', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    expect(
      iso(resolvePeriod({ from: '2026-03-01', until: '2026-03-31' }, now, 'Europe/Rome')),
    ).toEqual({
      from: '2026-02-28T23:00:00.000Z',
      until: '2026-03-31T22:00:00.000Z',
    });
    expect(iso(resolvePeriod({ from: '2026-12-10', until: '2026-12-10' }, now, 'UTC'))).toEqual({
      from: '2026-12-10T00:00:00.000Z',
      until: '2026-12-11T00:00:00.000Z',
    });
  });

  it('from after until is invalid_range, a 400-day range is invalid_range', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    expect(resolvePeriod({ from: '2026-12-10', until: '2026-12-09' }, now, 'UTC')).toEqual({
      error: 'invalid_range',
    });
    expect(resolvePeriod({ from: '2025-11-01', until: '2026-12-16' }, now, 'UTC')).toEqual({
      error: 'invalid_range',
    });
  });

  it('366 days is the longest range, 367 is not', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    // 2026-01-01 to 2027-01-01 is 366 days counted inclusively; 2026-01-01 to 2027-01-02 is 367.
    expect('error' in resolvePeriod({ from: '2026-01-01', until: '2027-01-01' }, now, 'UTC')).toBe(
      false,
    );
    expect(resolvePeriod({ from: '2026-01-01', until: '2027-01-02' }, now, 'UTC')).toEqual({
      error: 'invalid_range',
    });
  });

  it('a date that is not a real calendar day is invalid_range', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    for (const bad of ['2026-02-30', '2026-13-01', 'yesterday', '2026-1-1', '']) {
      expect(resolvePeriod({ from: bad, until: '2026-12-01' }, now, 'UTC')).toEqual({
        error: 'invalid_range',
      });
      expect(resolvePeriod({ from: '2026-01-01', until: bad }, now, 'UTC')).toEqual({
        error: 'invalid_range',
      });
    }
  });

  it('an unknown time zone falls back to UTC', () => {
    expect(
      iso(resolvePeriod(week('last_week'), new Date('2026-12-16T10:00:00Z'), 'Mars/Base')),
    ).toEqual({
      from: '2026-12-07T00:00:00.000Z',
      until: '2026-12-14T00:00:00.000Z',
    });
  });
});
