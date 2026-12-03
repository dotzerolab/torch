// Every word a person reads in the web app comes from the catalogs, and every date and number is formatted in the language
// of the person. These two scans read the source of the app (not the tests) and name where it is not so.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type Finding, findHardcodedText, findLocaleFreeFormatting } from './i18n-scan.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The source files of the web app: tracked or new, not tests, specs or the files that only run in a browser test. */
const sources = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'apps/web/src'],
  {
    cwd: root,
    encoding: 'utf8',
  },
)
  .split('\n')
  .filter((path) => /\.tsx?$/.test(path) && !/\.(?:test|spec)\.tsx?$/.test(path))
  // This file's neighbours are the scanners themselves.
  .filter((path) => !path.endsWith('/i18n-scan.ts'));

const describeAll = (findings: Finding[]) =>
  findings.map((finding) => `${finding.path}:${finding.line}  ${finding.found}`);

describe('the web app has no text of its own', () => {
  it('finds the source to read', () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it('has no JSX text with letters and no plain text in an aria-label, placeholder, title, alt or label', () => {
    const found = sources
      .filter((path) => path.endsWith('.tsx'))
      .flatMap((path) => findHardcodedText(path, readFileSync(join(root, path), 'utf8')));

    expect(describeAll(found)).toEqual([]);
  });

  it('formats every date and number in the language of the person', () => {
    const found = sources.flatMap((path) =>
      findLocaleFreeFormatting(path, readFileSync(join(root, path), 'utf8')),
    );

    expect(describeAll(found)).toEqual([]);
  });
});
