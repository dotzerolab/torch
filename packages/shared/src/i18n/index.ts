import en from './en.json' with { type: 'json' };
import it from './it.json' with { type: 'json' };

export type Locale = 'en' | 'it';
export const LOCALES: readonly Locale[] = ['en', 'it'];
/** English is the source language: its keys define what every other locale must translate. */
export const SOURCE_LOCALE: Locale = 'en';

export type Catalog = Record<string, string>;
export type Catalogs = Record<Locale, Catalog>;

const shipped: Catalogs = { en, it };
const logged = new Set<string>();

function logOnce(id: string, message: string) {
  if (logged.has(id)) return;
  logged.add(id);
  console.warn(message);
}

/**
 * Text for `key` in `locale`. `{name}` placeholders are filled from `vars` (callers always pass `brand`).
 * An unknown key returns the key itself and logs once; there is no silent fallback to another locale,
 * `pnpm i18n:check` is what keeps a missing translation from shipping.
 */
export function t(locale: Locale, key: string, vars?: Record<string, string>): string {
  const catalog = shipped[locale];
  const text = Object.hasOwn(catalog, key) ? catalog[key] : undefined;
  if (text === undefined) {
    logOnce(`${locale}:${key}`, `i18n: unknown key "${key}" for locale "${locale}"`);
    return key;
  }
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    vars && Object.hasOwn(vars, name) ? (vars[name] as string) : placeholder,
  );
}

/**
 * Text for a count: `key.one` for one and `key.other` for every other number, in the language's own plural rule (English and
 * Italian have the two forms). `{count}` is the number; `vars` fills the rest.
 */
export function tn(
  locale: Locale,
  key: string,
  count: number,
  vars?: Record<string, string>,
): string {
  const form = new Intl.PluralRules(locale).select(count) === 'one' ? 'one' : 'other';
  return t(locale, `${key}.${form}`, { ...vars, count: String(count) });
}

/** Keys of the source locale that another locale lacks (an empty translation counts as lacking). */
export function missingKeys(catalogs: Catalogs = shipped): { locale: Locale; key: string }[] {
  const missing: { locale: Locale; key: string }[] = [];
  for (const locale of LOCALES) {
    if (locale === SOURCE_LOCALE) continue;
    for (const key of Object.keys(catalogs[SOURCE_LOCALE])) {
      const text = Object.hasOwn(catalogs[locale], key) ? catalogs[locale][key] : undefined;
      if (typeof text !== 'string' || text.trim() === '') missing.push({ locale, key });
    }
  }
  return missing;
}

/** The `{name}` placeholders of a text, each once, in order of first use. */
export function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] as string))];
}

/**
 * Keys whose text names other placeholders in one language than in the other: a `{count}` the Italian forgot would print
 * as it is. A key one language lacks is `missingKeys`' business.
 */
export function placeholderMismatches(
  catalogs: Catalogs = shipped,
): { key: string; en: string[]; it: string[] }[] {
  const found: { key: string; en: string[]; it: string[] }[] = [];
  for (const [key, english] of Object.entries(catalogs.en)) {
    if (!Object.hasOwn(catalogs.it, key)) continue;
    const left = placeholdersOf(english);
    const right = placeholdersOf(catalogs.it[key] as string);
    if (left.length !== right.length || left.some((name) => !right.includes(name))) {
      found.push({ key, en: left, it: right });
    }
  }
  return found;
}

/** Locale for a browser language tag: `it`, `it-IT`... give Italian, everything else English. */
export function detectLocale(language: string | undefined): Locale {
  return language?.toLowerCase().split('-')[0] === 'it' ? 'it' : 'en';
}
