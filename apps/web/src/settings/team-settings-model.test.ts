import type { TeamSettings } from '@torch/shared/planning/team-settings';
import { describe, expect, it } from 'vitest';
import {
  closesActiveCycle,
  minuteToTime,
  previewWindows,
  settingsChanges,
  timeToMinute,
  timezoneChoices,
} from './team-settings-model.ts';

const saved: TeamSettings = {
  timezone: 'Europe/Rome',
  cyclesEnabled: true,
  cycleWeeks: 1,
  cycleStartWeekday: 1,
  cycleStartMinute: 0,
  cycleUpcoming: 2,
  triageEnabled: false,
  estimateScale: 'fibonacci',
};

describe('settingsChanges', () => {
  it('sends only the keys that changed', () => {
    expect(settingsChanges(saved, { ...saved, triageEnabled: true, cycleWeeks: 2 })).toEqual({
      triageEnabled: true,
      cycleWeeks: 2,
    });
  });

  it('is empty when nothing changed', () => {
    expect(settingsChanges(saved, { ...saved })).toEqual({});
  });
});

describe('previewWindows', () => {
  it('for Europe/Rome, weekly, Monday shows 2027-03-22 to 2027-03-29 across the March change', () => {
    const windows = previewWindows(saved, new Date('2027-03-18T12:00:00Z'));
    expect(windows).toHaveLength(3);
    expect(windows[0]).toMatchObject({ from: '2027-03-22', to: '2027-03-29' });
    expect(windows[1]).toMatchObject({ from: '2027-03-29', to: '2027-04-05' });
    expect(windows[2]).toMatchObject({ from: '2027-04-05', to: '2027-04-12' });
  });

  it('reads the days in the chosen zone, not the viewer’s', () => {
    // Monday 00:00 in Auckland is still Sunday in Los Angeles; the preview names the team's day.
    const auckland = previewWindows(
      { ...saved, timezone: 'Pacific/Auckland' },
      new Date('2027-03-18T12:00:00Z'),
    );
    expect(auckland[0]?.from).toBe('2027-03-22');
  });

  it('a weekly team whose active cycle ends 2027-03-24, switched to 2 weeks, previews 2027-03-24 to 2027-04-07 first', () => {
    // Wednesday 2027-03-24 00:00 in Rome is 2027-03-23T23:00:00Z (CET). The server chains from that end.
    const windows = previewWindows({ ...saved, cycleWeeks: 2 }, new Date('2027-03-18T12:00:00Z'), {
      activeEndsAt: new Date('2027-03-23T23:00:00Z'),
    });
    expect(windows).toHaveLength(3);
    expect(windows[0]).toMatchObject({ from: '2027-03-24', to: '2027-04-07' });
    expect(windows[1]).toMatchObject({ from: '2027-04-07', to: '2027-04-21' });
  });

  it('without an active cycle it counts from the next chosen weekday', () => {
    const windows = previewWindows(saved, new Date('2027-03-18T12:00:00Z'), {
      activeEndsAt: undefined,
    });
    expect(windows[0]).toMatchObject({ from: '2027-03-22' });
  });

  it('is empty for a zone the engine does not know', () => {
    expect(previewWindows({ ...saved, timezone: 'Mars/Olympus' }, new Date())).toEqual([]);
  });
});

describe('timezoneChoices', () => {
  it('lists every supported zone once, with the browser zone first', () => {
    const list = timezoneChoices('Europe/Rome');
    expect(list[0]).toBe('Europe/Rome');
    expect(new Set(list).size).toBe(list.length);
    expect(list).toContain('America/Los_Angeles');
    expect(list).toContain('UTC');
  });
});

describe('closesActiveCycle', () => {
  it('is true only when cycles go from on to off', () => {
    expect(closesActiveCycle(saved, { ...saved, cyclesEnabled: false })).toBe(true);
    expect(closesActiveCycle(saved, saved)).toBe(false);
    expect(closesActiveCycle({ ...saved, cyclesEnabled: false }, saved)).toBe(false);
  });
});

describe('time of day', () => {
  it('round-trips minutes and HH:MM', () => {
    expect(minuteToTime(0)).toBe('00:00');
    expect(minuteToTime(1439)).toBe('23:59');
    expect(timeToMinute('09:30')).toBe(570);
    expect(timeToMinute('')).toBeNull();
    expect(timeToMinute('25:00')).toBeNull();
  });
});
