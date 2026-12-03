import { detectLocale, type Locale, t, tn } from '@torch/shared/i18n';
import { createContext, type ReactNode, useCallback, useContext } from 'react';

const LocaleContext = createContext<Locale | undefined>(undefined);

/** Gives the design components the language of the page; without one they follow the browser. */
export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext) ?? detectLocale(navigator.language);
}

/** `t` bound to the current language, for the strings the components own (close, loading, ...). */
export function useT(): (key: string, vars?: Record<string, string>) => string {
  const locale = useLocale();
  return useCallback((key, vars) => t(locale, key, vars), [locale]);
}

/** `tn` bound to the current language: text for a count, in the singular or the plural of the language. */
export function useTn(): (key: string, count: number, vars?: Record<string, string>) => string {
  const locale = useLocale();
  return useCallback((key, count, vars) => tn(locale, key, count, vars), [locale]);
}
