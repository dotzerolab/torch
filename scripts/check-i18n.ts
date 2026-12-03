// `pnpm i18n:check`.
//   fails   a locale lacks a key that en.json has; a `{name}` placeholder is in one language and not the other; a key the
//           source uses (`t('a.b')`, `labelKey: 'a.b'`) is not in en.json; a template head (`t(`a.${x}`)`) has no key under it.
//   reports (does not fail) the keys no source mentions, and the Italian texts that are the English ones, except the words
//           listed in the same-in-both file (names such as "Team" or "Backlog" are the same word in both languages).
// Usage: node scripts/check-i18n.ts [--dir <catalogs>] [--src <folder>]... [--same <file>]
//   no flag      the shipped catalogs, the source of the web app, the server and the shared package
//   --dir <d>    the catalogs in `d` (en.json and it.json); the source is not read unless --src says where
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Catalogs,
  LOCALES,
  missingKeys,
  placeholderMismatches,
} from '../packages/shared/src/i18n/index.ts';
import { type SourceFile, scanKeyUsage, untranslatedKeys, usageProblems } from './i18n-usage.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const flags = (name: string) =>
  process.argv.flatMap((arg, index) => (arg === name ? [process.argv[index + 1] ?? ''] : []));

const dir = flags('--dir')[0] ?? join(root, 'packages/shared/src/i18n');
const explicitSources = flags('--src');
const sources =
  explicitSources.length > 0
    ? explicitSources
    : flags('--dir').length > 0
      ? []
      : ['apps/web/src', 'apps/server/src', 'packages/shared/src'].map((folder) =>
          join(root, folder),
        );
const sameFile =
  flags('--same')[0] ??
  (flags('--dir').length > 0
    ? join(dir, 'same-in-both.json')
    : join(root, 'scripts/i18n-same-in-both.json'));

const catalogs = Object.fromEntries(
  LOCALES.map((locale) => [locale, JSON.parse(readFileSync(join(dir, `${locale}.json`), 'utf8'))]),
) as Catalogs;

/** The source files of a folder the person's text can come from: not tests, specs, browser-test code or dependencies. */
function sourceFiles(folder: string): SourceFile[] {
  const found: SourceFile[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'node_modules' && name !== 'e2e' && name !== 'migrations') walk(path);
      } else if (/\.[cm]?[jt]sx?$/.test(name) && !/\.(?:test|spec)\./.test(name)) {
        found.push({ path: relative(root, path), content: readFileSync(path, 'utf8') });
      }
    }
  };
  walk(folder);
  return found;
}

const failures: string[] = [];

const missing = missingKeys(catalogs);
if (missing.length > 0) {
  failures.push(`${missing.length} missing translation(s) in ${dir}:`);
  for (const { locale, key } of missing) failures.push(`  [${locale}] ${key}`);
}

const mismatched = placeholderMismatches(catalogs);
if (mismatched.length > 0) {
  failures.push(`${mismatched.length} key(s) with different placeholders in en and it:`);
  for (const { key, en, it } of mismatched) {
    failures.push(`  ${key}: en {${en.join(', ')}} / it {${it.join(', ')}}`);
  }
}

const usage = scanKeyUsage(sources.flatMap(sourceFiles));
if (sources.length > 0) {
  const { unknown, emptyPrefixes } = usageProblems(usage, catalogs.en);
  if (unknown.length > 0) {
    failures.push(`${unknown.length} key(s) used in the source and missing from en.json:`);
    for (const use of unknown) failures.push(`  ${use.key}  (${use.path}:${use.line})`);
  }
  if (emptyPrefixes.length > 0) {
    failures.push(
      `${emptyPrefixes.length} key prefix(es) used in the source with no key under it:`,
    );
    for (const use of emptyPrefixes) failures.push(`  ${use.prefix}  (${use.path}:${use.line})`);
  }
}

if (failures.length > 0) {
  console.error('i18n:check failed:');
  for (const line of failures) console.error(line);
  process.exit(1);
}

// Reported, never failed: they need a person to look.
const sameInBoth = new Set<string>(
  existsSync(sameFile) ? (JSON.parse(readFileSync(sameFile, 'utf8')) as string[]) : [],
);
if (sources.length > 0) {
  const unused = usage.unused(catalogs.en);
  if (unused.length > 0)
    console.info(
      `i18n:check info: ${unused.length} key(s) no source mentions: ${unused.join(', ')}`,
    );
}
const same = untranslatedKeys(catalogs, sameInBoth);
if (same.length > 0) {
  console.info(
    `i18n:check info: ${same.length} Italian text(s) equal to the English: ${same.join(', ')}`,
  );
}
console.info(`i18n:check ok (${LOCALES.join(', ')})`);
