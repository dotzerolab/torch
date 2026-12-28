import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSharedDatabase } from '../../../apps/server/src/test/shared-database.ts';
import { generateSecret } from '../../../apps/server/src/tokens/format.ts';
import { listen } from './test/listen.ts';
import { companionWorld } from './test/world.ts';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const TIMEOUT = 30_000;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[companion/cli.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

let base: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'companion-cli-')));
  await mkdir(join(base, 'home'));
  await mkdir(join(base, 'project'));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

type Run = { env: Record<string, string>; argv?: string[]; cwd?: string };

/** The program as an application starts it: its own process, nothing of this one's environment but the path. */
function start({ env, argv = [], cwd = join(base, 'project') }: Run) {
  const child = spawn(process.execPath, [CLI, ...argv], {
    cwd,
    env: { PATH: process.env.PATH ?? '', HOME: join(base, 'home'), ...env },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => {
    out += chunk;
  });
  child.stderr.on('data', (chunk) => {
    err += chunk;
  });
  const ended = new Promise<number | null>((done) => child.on('close', done));
  return {
    send: (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`),
    end: () => child.stdin.end(),
    kill: () => child.kill(),
    ended,
    out: () => out,
    err: () => err,
  };
}

const variables = () => ({
  COMPANION_SERVER_URL: 'https://tracker.example.test',
  COMPANION_TOKEN: generateSecret('personal').secret,
});

describe('a start that is refused', () => {
  it.each([
    [
      'a token in a flag',
      () => ({ env: {}, argv: [`--token=${generateSecret('personal').secret}`] }),
    ],
    [
      'certificate checking turned off',
      () => ({ env: { ...variables(), NODE_TLS_REJECT_UNAUTHORIZED: '0' } }),
    ],
    ['no token', () => ({ env: { COMPANION_SERVER_URL: 'https://tracker.example.test' } })],
    [
      'an instance that does not answer',
      () => ({ env: { ...variables(), COMPANION_SERVER_URL: 'http://127.0.0.1:1' } }),
    ],
  ])(
    'with %s: ends with 1, says why on standard error, writes nothing else',
    async (_name, run) => {
      const given: Run = run();
      const program = start(given);
      expect(await program.ended).toBe(1);
      expect(program.out()).toBe('');
      expect(program.err()).toMatch(/^torch-companion: /);
      expect(program.err()).not.toMatch(/trchp_[A-Za-z0-9_-]{43}/);
      expect(program.err()).not.toContain('    at ');
    },
    TIMEOUT,
  );

  it(
    '--help and --version answer on standard error',
    async () => {
      for (const flag of ['--help', '--version']) {
        const program = start({ env: {}, argv: [flag] });
        expect(await program.ended).toBe(0);
        expect(program.out()).toBe('');
        expect(program.err()).not.toBe('');
      }
    },
    TIMEOUT,
  );
});

describe.skipIf(!databaseUrl)('as a process', () => {
  const getDb = useSharedDatabase();

  it(
    'writes only the protocol to standard output, and says on standard error that it has no folder',
    async () => {
      const w = await companionWorld(getDb());
      const server = await listen(w.t.app);
      const token = w.seeded.people.member.secret;
      const program = start({
        env: { COMPANION_SERVER_URL: server.url, COMPANION_TOKEN: token },
        cwd: join(base, 'home'),
      });
      try {
        program.send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'Example client', version: '1.0.0' },
          },
        });
        program.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        program.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        program.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'me' } });
        await expect.poll(() => program.out().includes('"id":3'), { timeout: 20_000 }).toBe(true);
        program.end();
        await program.ended;

        const lines = program.out().split('\n').filter(Boolean);
        expect(lines.length).toBeGreaterThanOrEqual(3);
        for (const line of lines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
        expect(program.err()).toContain('--root');
        expect(program.out() + program.err()).not.toContain(token);
      } finally {
        program.kill();
        await server.close();
        await w.close();
      }
    },
    TIMEOUT,
  );
});
