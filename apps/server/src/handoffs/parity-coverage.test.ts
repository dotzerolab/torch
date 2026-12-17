// The twelve operations of the handoff surface (spec §7) as one coverage check. Every other surface (a tool server, the web
// app) offers these same operations, and the service-level tests in `parity-core|views|files.test.ts` are where each one is
// pinned, one test per operation, titled with the operation's name. This file fails when a name loses its test (a rename, a
// deletion) and when one of those tests does not pass, so a missing operation cannot go unnoticed.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

export const OPERATIONS = [
  'handoff_send',
  'handoff_inbox',
  'handoff_sent',
  'handoff_get',
  'handoff_set_status',
  'handoff_nudge',
  'handoff_cancel',
  'handoff_close_for',
  'handoff_read_file',
  'team_list',
  'team_load',
  'handoff_report',
] as const;

const here = dirname(fileURLToPath(import.meta.url));
const FILES = ['parity-core.test.ts', 'parity-views.test.ts', 'parity-files.test.ts'];

/** The titles of the `it(...)` calls of some test sources. */
export function testTitles(sources: string[]): string[] {
  const titles: string[] = [];
  for (const source of sources) {
    for (const match of source.matchAll(/^\s*it\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gm)) {
      titles.push(match[2] as string);
    }
  }
  return titles;
}

/** The operations that no title starts with `<name>:`. */
export function uncovered(titles: string[], operations: readonly string[]): string[] {
  return operations.filter((name) => !titles.some((title) => title.startsWith(`${name}:`)));
}

describe('the coverage of the handoff operations', () => {
  const sources = FILES.map((file) => readFileSync(join(here, file), 'utf8'));
  const titles = testTitles(sources);

  it('finds a missing operation and a title that only looks alike', () => {
    expect(
      uncovered(['handoff_send: a', 'handoff_sent: b'], ['handoff_send', 'handoff_inbox']),
    ).toEqual(['handoff_inbox']);
    // A title must start with the name and a colon: a longer name does not count for a shorter one.
    expect(
      uncovered(['handoff_sender: x', 'team_list_all: y'], ['handoff_send', 'team_list']),
    ).toEqual(['handoff_send', 'team_list']);
    expect(testTitles([`it('a: b', async () => {})\n  it("c: d", () => {})`])).toEqual([
      'a: b',
      'c: d',
    ]);
  });

  it('every one of the twelve titles starts a test in parity-core, parity-views or parity-files', () => {
    expect(OPERATIONS).toHaveLength(12);
    expect(uncovered(titles, OPERATIONS)).toEqual([]);
  });

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl)
    console.warn('[handoffs/parity-coverage.test] SKIPPED: DATABASE_URL is not set.');

  it.skipIf(!databaseUrl)(
    'each of those tests passes',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'parity-'));
      const outputFile = join(dir, 'result.json');
      try {
        const run = spawnSync(
          'pnpm',
          [
            'exec',
            'vitest',
            'run',
            ...FILES.map((file) => join('apps/server/src/handoffs', file)),
            '--reporter=json',
            `--outputFile=${outputFile}`,
            '--maxWorkers=1',
          ],
          { cwd: join(here, '..', '..', '..', '..'), encoding: 'utf8', env: process.env },
        );
        const report = JSON.parse(readFileSync(outputFile, 'utf8')) as {
          testResults: { assertionResults: { title: string; status: string }[] }[];
        };
        const results = report.testResults.flatMap((file) => file.assertionResults);
        for (const name of OPERATIONS) {
          const found = results.filter((result) => result.title.startsWith(`${name}:`));
          expect(found.length, `${name} has a test`).toBeGreaterThan(0);
          expect(
            found.filter((result) => result.status !== 'passed').map((result) => result.title),
            `${name} passes`,
          ).toEqual([]);
        }
        expect(run.status, run.stderr.slice(-500)).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
