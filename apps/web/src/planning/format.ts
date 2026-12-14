import type { Locale } from '@torch/shared/i18n';

/** A calendar day (`2026-03-09`) written for the person's language. A day has no time zone, so none is applied. */
export function formatDay(locale: Locale, day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  if (!year || !month || !date) return day;
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, date)));
}
