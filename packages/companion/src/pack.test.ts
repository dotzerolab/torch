import { execFileSync, spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import serverPackage from '../../../apps/server/package.json' with { type: 'json' };
import companionPackage from '../package.json' with { type: 'json' };
import { type Tree, temporaryTree } from './test/tree.ts';

// Builds the file an instance serves, into a temporary folder, and looks at what a person would install.
const BUILD = fileURLToPath(new URL('../build.mjs', import.meta.url));
const REPOSITORY = fileURLToPath(new URL('../../..', import.meta.url));

let tree: Tree;
let unpacked: string;

beforeAll(async () => {
  tree = await temporaryTree();
  execFileSync(process.execPath, [BUILD, '--out', tree.at('out')], { stdio: 'pipe' });
  await tree.folder('unpacked');
  execFileSync('tar', ['-xzf', tree.at('out/companion.tgz'), '-C', tree.at('unpacked')]);
  unpacked = tree.at('unpacked/package');
}, 120_000);
afterAll(async () => {
  await tree.remove();
});

const manifest = async () => JSON.parse(await readFile(join(unpacked, 'package.json'), 'utf8'));

describe('the package an instance serves', () => {
  it('has the version of the server, and moves with it', async () => {
    expect((await manifest()).version).toBe(serverPackage.version);
    expect(companionPackage.version).toBe(serverPackage.version);
  });

  it('has no dependency and no script to run at install', async () => {
    const found = await manifest();
    for (const key of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
      'bundleDependencies',
      'scripts',
    ]) {
      expect(found).not.toHaveProperty(key);
    }
    expect(found.bin).toEqual(companionPackage.bin);
    expect(found.engines).toEqual({ node: '>=22' });
    expect(found.type).toBe('module');
  });

  it('holds one program and the licences, nothing else', async () => {
    const files = (await readdir(unpacked, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(unpacked.length + 1))
      .sort();
    expect(files).toEqual([
      'LICENSE',
      'NOTICE',
      'THIRD_PARTY_LICENSES.txt',
      'dist/cli.js',
      'package.json',
    ]);
  });

  it('runs with Node alone, from where it was unpacked', () => {
    const run = spawnSync(process.execPath, [join(unpacked, 'dist/cli.js'), '--version'], {
      cwd: unpacked,
    });
    expect(run.status).toBe(0);
    expect(run.stdout.toString()).toBe('');
    expect(run.stderr.toString().trim()).toBe(serverPackage.version);
  });

  it('names the licence of what is built into it', async () => {
    const licences = await readFile(join(unpacked, 'THIRD_PARTY_LICENSES.txt'), 'utf8');
    for (const name of ['@modelcontextprotocol/client', '@modelcontextprotocol/server', 'zod']) {
      expect(licences).toContain(`\n${name} `);
    }
    expect(licences).not.toContain('@torch/');
  });

  it('holds no path of the computer that built it', async () => {
    const program = await readFile(join(unpacked, 'dist/cli.js'), 'utf8');
    expect(program).not.toContain(REPOSITORY.replace(/\/$/, ''));
    expect(await readFile(join(unpacked, 'THIRD_PARTY_LICENSES.txt'), 'utf8')).not.toContain(
      REPOSITORY,
    );
  });
});
