// Where the key may go, and who may hold it, checked on the source itself: a later change that names another host,
// sends the key from another file, or pulls the test-only schema library into the server fails here.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LINEAR_HTTP } from '../phase.ts';

const IMPORT_DIR = fileURLToPath(new URL('..', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Files of the import that run in the server: not tests, and not the one file that holds the addresses. */
const SERVER_FILES = sources(IMPORT_DIR).filter(
  (path) => relative(IMPORT_DIR, path) !== 'phase.ts',
);

const ADDRESS = /https?:\/\/[^\s'"`)>\]]+/gi;
const HOST_NAME =
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|app|dev|co|cloud|test|local)\b(?!\()/gi;

const hostsIn = (text: string): string[] => [
  ...(text.match(ADDRESS) ?? []),
  ...(text.match(HOST_NAME) ?? []),
];

describe('hosts', () => {
  it('there are source files to look at', () => {
    expect(SERVER_FILES.length).toBeGreaterThan(3);
  });

  it('no file of the import names an outside host, but the one that holds the constants', () => {
    const found: string[] = [];
    for (const path of SERVER_FILES) {
      const text = readFileSync(path, 'utf8');
      for (const match of hostsIn(text)) {
        found.push(`${relative(IMPORT_DIR, path)}: ${match}`);
      }
    }
    expect(found).toEqual([]);
  });

  it('knows how to fail: an address, a host name or a test host in a file is found', () => {
    expect(hostsIn("fetch('https://api.example.net/graphql')").length).toBeGreaterThan(0);
    expect(hostsIn("const host = 'files.example.org';")).toEqual(['files.example.org']);
    expect(hostsIn("const url = 'http://127.0.0.1:3000/x';").length).toBeGreaterThan(0);
    expect(hostsIn('const ok = /x/.test(value); // nothing here')).toEqual([]);
  });

  it('the constants name the two hosts of Linear and nothing else', () => {
    expect(new URL(LINEAR_HTTP.apiUrl).hostname).toBe('api.linear.app');
    expect(LINEAR_HTTP.fileHosts).toEqual(['uploads.linear.app']);
    const text = readFileSync(join(IMPORT_DIR, 'phase.ts'), 'utf8');
    const hosts = new Set((text.match(HOST_NAME) ?? []).map((h) => h.toLowerCase()));
    expect([...hosts].sort()).toEqual(['api.linear.app', 'uploads.linear.app']);
  });

  it('only the client and the file download send the key', () => {
    const holders = SERVER_FILES.filter((path) =>
      /\bauthorization\b/i.test(readFileSync(path, 'utf8')),
    );
    expect(holders.map((path) => relative(IMPORT_DIR, path)).sort()).toEqual([
      join('files', 'download.ts'),
      join('linear', 'client.ts'),
    ]);
  });

  it('the test-only schema library is not used by the server', () => {
    const users = SERVER_FILES.filter((path) =>
      /from 'graphql[/']/.test(readFileSync(path, 'utf8')),
    );
    expect(users.map((path) => relative(IMPORT_DIR, path))).toEqual([]);
  });
});
