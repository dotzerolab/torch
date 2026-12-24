import { useMemo } from 'react';
import { useLocale } from '../../design/locale.tsx';

/** Dates of the page in the language of the person: "Dec 1, 2026", "1 dic 2026". */
export function useDateFormat(): (iso: string) => string {
  const locale = useLocale();
  const format = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }), [locale]);
  return (iso) => format.format(new Date(iso));
}

/** A call's time of day too: "Dec 20, 2026, 9:30 AM". */
export function useDateTimeFormat(): (iso: string) => string {
  const locale = useLocale();
  const format = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }),
    [locale],
  );
  return (iso) => format.format(new Date(iso));
}

/** The rows that still work come first, the ended ones after them; each group keeps the order the server gave. */
export function liveFirst<T>(rows: readonly T[], isEnded: (row: T) => boolean): T[] {
  return [...rows.filter((row) => !isEnded(row)), ...rows.filter(isEnded)];
}
