import type { Locale } from '@torch/shared/i18n';

const UNITS: { unit: Intl.RelativeTimeFormatUnit; ms: number }[] = [
  { unit: 'day', ms: 86_400_000 },
  { unit: 'hour', ms: 3_600_000 },
  { unit: 'minute', ms: 60_000 },
];

/** "5 minutes ago", "yesterday": a moment as a person reads it in a list, in the language of the page. */
export function formatRelative(locale: Locale, iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const diff = then - now;
  const age = Math.abs(diff);
  // Past a week the day says more than a count of days.
  if (age >= 7 * 86_400_000) {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(then);
  }
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  for (const { unit, ms } of UNITS) {
    if (age >= ms) return formatter.format(Math.round(diff / ms), unit);
  }
  return formatter.format(0, 'minute');
}

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte'] as const;

/** A file size as a person reads it ("2 kB", "1.5 MB"), in the language of the page. */
export function formatBytes(locale: Locale, bytes: number): string {
  let value = Math.max(bytes, 0);
  let unit = 0;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: BYTE_UNITS[unit],
    unitDisplay: 'narrow',
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}
