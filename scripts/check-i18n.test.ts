import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'check-i18n.ts');

function run(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 15_000 });
}

describe('pnpm i18n:check', () => {
  it('exits 0 for the shipped catalogs', () => {
    const result = run();

    expect(result.status).toBe(0);
  });

  it('exits 1 and names the key when a locale has a gap', () => {
    const result = run('--dir', join(here, 'fixtures', 'i18n-gap'));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('it');
    expect(result.stderr).toContain('only.in.english');
  });

  it('exits 1 for a key the source uses that en.json lacks, a template head with no key and a placeholder only in English', () => {
    const bad = join(here, 'fixtures', 'i18n-usage-bad');
    const result = run('--dir', bad, '--src', join(bad, 'src'));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('shell.setings');
    expect(result.stderr).toContain('app.ts:5');
    expect(result.stderr).toContain('issue.severity.');
    expect(result.stderr).toContain('shell.hello');
    expect(result.stderr).not.toContain('issue.priority.');
  });

  it('exits 0 for a clean source, reports what nothing mentions, and passes the words that are the same in both languages', () => {
    const ok = join(here, 'fixtures', 'i18n-usage-ok');
    const result = run('--dir', ok, '--src', join(ok, 'src'));

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('shell.unused');
    expect(result.stdout).not.toContain('shell.same');
    expect(result.stdout).toContain('i18n:check ok');
  });

  it('does not read any source when only --dir is given', () => {
    const bad = join(here, 'fixtures', 'i18n-usage-bad');
    const result = run('--dir', bad);

    // Only the placeholder problem is left: the unknown keys are in a source nobody asked to read.
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('shell.hello');
    expect(result.stderr).not.toContain('shell.setings');
  });
});
