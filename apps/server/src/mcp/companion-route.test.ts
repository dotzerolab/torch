import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import serverPackage from '../../package.json' with { type: 'json' };
import { createApp } from '../app.ts';
import { readMcpConfig } from '../oauth/config.ts';
import { testBrand } from '../test/auth-app.ts';

const BUILD = fileURLToPath(new URL('../../../../packages/companion/build.mjs', import.meta.url));
const PATH = '/mcp/companion.tgz';

let folder: string;
let built: string;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'companion-route-'));
  execFileSync(process.execPath, [BUILD, '--out', join(folder, 'out')], { stdio: 'pipe' });
  built = join(folder, 'out', 'companion.tgz');
}, 120_000);
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

function app(tarball: string, env: Record<string, string> = {}) {
  const made = createApp({
    brand: testBrand,
    config: { appUrl: 'https://tracker.example.test', trustProxy: false },
    mcp: readMcpConfig(env),
    companionTarball: tarball,
  });
  return {
    request: async (path: string, init?: RequestInit) =>
      made.fetch(new Request(`https://tracker.example.test${path}`, init)),
  };
}

describe('the companion an instance serves', () => {
  it("serves a gzip whose package.json has the server's version, with no sign-in", async () => {
    const response = await app(built).request(PATH);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/gzip');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const copy = join(folder, 'served.tgz');
    await writeFile(copy, Buffer.from(await response.arrayBuffer()));
    expect(await readFile(copy)).toEqual(await readFile(built));
    const manifest = execFileSync('tar', ['-xzOf', copy, 'package/package.json']);
    expect(JSON.parse(manifest.toString()).version).toBe(serverPackage.version);
  });

  it('is 404 when connected clients are turned off', async () => {
    const response = await app(built, { MCP_ENABLED: 'false' }).request(PATH);
    expect(response.status).toBe(404);
  });

  it('is 404 when the build holds no such file, and says nothing of where it looked', async () => {
    const response = await app(join(folder, 'missing.tgz')).request(PATH);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(folder);
  });

  it('answers to reading only', async () => {
    const response = await app(built).request(PATH, { method: 'POST' });
    expect(response.status).toBe(404);
  });
});
