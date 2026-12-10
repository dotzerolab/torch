import { describe, expect, it } from 'vitest';
import { teamSettingsInput } from './team-settings.ts';

describe('teamSettingsInput', () => {
  it('accepts any subset of the settings', () => {
    expect(teamSettingsInput.parse({ cycleWeeks: 3 })).toEqual({ cycleWeeks: 3 });
    expect(
      teamSettingsInput.parse({
        timezone: 'Europe/Rome',
        cyclesEnabled: true,
        cycleWeeks: 8,
        cycleStartWeekday: 7,
        cycleStartMinute: 1439,
        cycleUpcoming: 6,
        triageEnabled: true,
        estimateScale: 'exponential',
      }),
    ).toMatchObject({ estimateScale: 'exponential' });
  });

  it('refuses an empty body and unknown fields', () => {
    expect(teamSettingsInput.safeParse({}).success).toBe(false);
    expect(teamSettingsInput.safeParse({ colour: 'red' }).success).toBe(false);
  });

  it.each([
    { cycleWeeks: 0 },
    { cycleWeeks: 9 },
    { cycleWeeks: 1.5 },
    { cycleStartWeekday: 0 },
    { cycleStartWeekday: 8 },
    { cycleStartMinute: -1 },
    { cycleStartMinute: 1440 },
    { cycleUpcoming: 0 },
    { cycleUpcoming: 7 },
    { estimateScale: 'tshirt' },
    { cyclesEnabled: 'yes' },
    { triageEnabled: 1 },
  ])('refuses %j', (body) => {
    expect(teamSettingsInput.safeParse(body).success).toBe(false);
  });

  it('leaves the validity of a zone to the service (it answers 422, not 400)', () => {
    expect(teamSettingsInput.safeParse({ timezone: 'Mars/Base' }).success).toBe(true);
  });
});
