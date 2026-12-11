// The planning settings of a team: what an owner or admin may change and what a reader gets back.
// No Node imports: this file reaches the browser bundle.
import { z } from 'zod';
import { ESTIMATE_SCALES, type EstimateScale } from '../db/enums.ts';

export type TeamSettings = {
  /** IANA zone the team's cycles are computed in. */
  timezone: string;
  cyclesEnabled: boolean;
  /** Length of a cycle in weeks, 1-8. */
  cycleWeeks: number;
  /** ISO weekday the first cycle starts on, 1 = Monday .. 7 = Sunday. */
  cycleStartWeekday: number;
  /** Minute of the day the first cycle starts, 0-1439. */
  cycleStartMinute: number;
  /** How many upcoming cycles exist ahead of the active one, 1-6. */
  cycleUpcoming: number;
  triageEnabled: boolean;
  estimateScale: EstimateScale;
};

export const TEAM_SETTING_KEYS = [
  'timezone',
  'cyclesEnabled',
  'cycleWeeks',
  'cycleStartWeekday',
  'cycleStartMinute',
  'cycleUpcoming',
  'triageEnabled',
  'estimateScale',
] as const satisfies readonly (keyof TeamSettings)[];

/**
 * A change to the settings: any non-empty subset, unknown fields refused. The zone is only checked for shape here; whether
 * it is a real IANA zone is the service's call (422 `invalid_timezone`).
 */
export const teamSettingsInput = z
  .strictObject({
    timezone: z.string().max(64).optional(),
    cyclesEnabled: z.boolean().optional(),
    cycleWeeks: z.number().int().min(1).max(8).optional(),
    cycleStartWeekday: z.number().int().min(1).max(7).optional(),
    cycleStartMinute: z.number().int().min(0).max(1439).optional(),
    cycleUpcoming: z.number().int().min(1).max(6).optional(),
    triageEnabled: z.boolean().optional(),
    estimateScale: z.enum(ESTIMATE_SCALES).optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'at least one setting is required',
  });
export type TeamSettingsInput = z.infer<typeof teamSettingsInput>;
