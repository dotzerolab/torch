// The period of the handoff report as the person picks it, and the query the server reads it from. A period the server
// would refuse (days outside 1 to 366, an impossible or reversed date, more than 366 days) gives `null`: nothing is asked.
import { MAX_REPORT_DAYS } from '@torch/shared/handoff-period';
import { useCallback } from 'react';
import { usePolled } from '../inbox/usePolled.ts';
import { fetchReport } from './api.ts';
import type { HandoffReport } from './types.ts';

export type PeriodChoice =
  | { kind: 'last_week' }
  | { kind: 'this_week' }
  | { kind: 'days'; days: string }
  | { kind: 'range'; from: string; until: string };

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Milliseconds of a real calendar day written `YYYY-MM-DD`, or null. */
function dayOf(value: string): number | null {
  const match = DAY.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  const real =
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day;
  return real ? time : null;
}

export type PeriodProblem = 'days' | 'range';

/** Why a choice cannot be asked, or null when it can. */
export function periodProblem(choice: PeriodChoice): PeriodProblem | null {
  if (choice.kind === 'days') {
    const days = /^\d{1,3}$/.test(choice.days) ? Number(choice.days) : Number.NaN;
    return days >= 1 && days <= MAX_REPORT_DAYS ? null : 'days';
  }
  if (choice.kind === 'range') {
    const from = dayOf(choice.from);
    const until = dayOf(choice.until);
    if (from === null || until === null || from > until) return 'range';
    // `until` is included: 366 days apart at most means 365 days between the two dates.
    return (until - from) / 86_400_000 + 1 <= MAX_REPORT_DAYS ? null : 'range';
  }
  return null;
}

export function reportQuery(choice: PeriodChoice): string | null {
  if (periodProblem(choice) !== null) return null;
  switch (choice.kind) {
    case 'last_week':
    case 'this_week':
      return `period=${choice.kind}`;
    case 'days':
      return `period=days&days=${Number(choice.days)}`;
    case 'range':
      return `from=${choice.from}&until=${choice.until}`;
  }
}

/** The report of a period, kept fresh like the Inbox; `query` null reads nothing and answers nothing. */
export function useReport(workspaceId: string, query: string | null) {
  return usePolled<HandoffReport | null>(
    `report:${workspaceId}:${query ?? ''}`,
    useCallback(
      () => (query === null ? Promise.resolve(null) : fetchReport(workspaceId, query)),
      [workspaceId, query],
    ),
  );
}
