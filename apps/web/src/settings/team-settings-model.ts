// The pure side of the team settings dialog: what changed, the time zone list, the preview of the next windows.
import {
  cycleWindows,
  firstCycleStart,
  isValidTimezone,
  localDay,
} from '@torch/shared/planning/calendar';
import {
  TEAM_SETTING_KEYS,
  type TeamSettings,
  type TeamSettingsInput,
} from '@torch/shared/planning/team-settings';

/** The keys whose value differs from what the server holds: the only ones a save sends. */
export function settingsChanges(saved: TeamSettings, draft: TeamSettings): TeamSettingsInput {
  const changes: Record<string, unknown> = {};
  for (const key of TEAM_SETTING_KEYS) {
    if (saved[key] !== draft[key]) changes[key] = draft[key];
  }
  return changes as TeamSettingsInput;
}

type EstimateScale = TeamSettings['estimateScale'];

// A record, so a scale added to the shared list is a type error here until the dialog offers it.
const SCALES: Record<EstimateScale, null> = {
  off: null,
  linear: null,
  fibonacci: null,
  exponential: null,
};
/** The estimate scales the dialog offers, in the order of the shared list. */
export const ESTIMATE_SCALE_CHOICES = Object.keys(SCALES) as EstimateScale[];

/** Turning cycles off leaves the active cycle running until its end; the dialog says so. */
export function closesActiveCycle(saved: TeamSettings, draft: TeamSettings): boolean {
  return saved.cyclesEnabled && !draft.cyclesEnabled;
}

/** The zone the browser runs in; the picker offers it first and a team switching cycles on starts from it. */
export function browserTimezone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimezone(zone) ? zone : 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Every zone the engine knows, once, with `first` (the browser's) at the top. The list is the only way to choose one. */
export function timezoneChoices(first: string = browserTimezone()): string[] {
  let all: string[] = [];
  try {
    all = Intl.supportedValuesOf('timeZone');
  } catch {
    all = [];
  }
  const set = new Set<string>([first, ...all, 'UTC']);
  return [first, ...[...set].filter((zone) => zone !== first).sort()].filter(isValidTimezone);
}

export type PreviewWindow = { from: string; to: string };

/**
 * The next three windows the settings would give, as the team's calendar days. A team that already runs a cycle keeps it
 * as it is: the server chains the windows after it from the end of the active cycle (`activeEndsAt`). Without one (cycles
 * being turned on, or a pause) the first start is the next chosen weekday and time at or after `now`. Each window starts
 * where the one before ends. Empty for a zone the engine rejects.
 */
export function previewWindows(
  settings: Pick<
    TeamSettings,
    'timezone' | 'cycleWeeks' | 'cycleStartWeekday' | 'cycleStartMinute'
  >,
  now: Date,
  options: { count?: number; activeEndsAt?: Date | undefined } = {},
): PreviewWindow[] {
  const count = options.count ?? 3;
  if (!isValidTimezone(settings.timezone)) return [];
  const calendar = {
    timezone: settings.timezone,
    weeks: settings.cycleWeeks,
    startWeekday: settings.cycleStartWeekday,
    startMinute: settings.cycleStartMinute,
  };
  const first = options.activeEndsAt ?? firstCycleStart(calendar, now);
  return cycleWindows(calendar, first, count).map((window) => ({
    from: localDay(window.startsAt, settings.timezone),
    to: localDay(window.endsAt, settings.timezone),
  }));
}

export const minuteToTime = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** `HH:MM` to minutes of the day; null for anything else. */
export function timeToMinute(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}
