// The whole surface as a person meets it: the server built and started as a process on a port, with a real database and
// a real object storage, a client over the network, and the local companion installed from the file that server hands
// out, into a folder of its own. Nothing here calls the app in memory. Invented data and temporary folders only.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { memberToken } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../auth/tokens.ts';
import type { Db } from '../db.ts';
import { readStorageConfig } from '../files/config.ts';
import { ensureBucket } from '../files/storage.ts';
import { releaseDue } from '../handoffs/release.ts';
import { withTempDatabase } from '../test/fixtures.ts';
import { callTool, connectMcp, credentialsIn, makeMcpToken } from '../test/mcp.ts';
import { type McpWorld, seedMcpWorld } from '../test/mcp-fixtures.ts';

const databaseUrl = process.env.DATABASE_URL;
const storage = readStorageConfig(process.env);

if (!databaseUrl || !storage) {
  console.warn(
    '[mcp/e2e.test] SKIPPED: DATABASE_URL or S3_ENDPOINT is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set them (see .env.example).',
  );
}

const REPOSITORY = fileURLToPath(new URL('../../../..', import.meta.url));
const run = (command: string, args: string[], env: NodeJS.ProcessEnv = process.env) =>
  execFileSync(command, args, { cwd: REPOSITORY, env, stdio: 'pipe' });

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(new Error('port')),
      );
    });
  });

type Answer = { isError: boolean; data: unknown };
/** The data of an answer that is expected to be one (a refusal fails the test with its text). */
function ok(answer: Answer) {
  expect(answer.isError, JSON.stringify(answer.data)).toBe(false);
  expect(credentialsIn(answer.data)).toEqual([]);
  // biome-ignore lint/suspicious/noExplicitAny: a test reads fields of an answer it has just shaped.
  return answer.data as Record<string, any>;
}

// Every call here crosses the network to another process: more time than a test of one process needs.
describe.skipIf(!databaseUrl || !storage)(
  'a started server and real clients',
  { timeout: 30_000 },
  () => {
    let folder = '';
    let base = '';
    let db: Db;
    let world: McpWorld;
    let server: ChildProcess;
    let serverOutput = '';
    let release: (() => void) | undefined;
    let finished: Promise<unknown> | undefined;
    const clients: Client[] = [];

    const at = (...parts: string[]) => join(folder, ...parts);

    beforeAll(async () => {
      folder = await realpath(await mkdtemp(join(tmpdir(), 'e2e-')));
      // The server bundle and, beside it, the companion file it serves: what `pnpm build` writes, in a folder of the test.
      run('pnpm', ['--filter', '@torch/server', 'run', 'build', `--outfile=${at('dist/main.js')}`]);
      run(process.execPath, ['packages/companion/build.mjs', '--out', at('dist')]);

      await new Promise<void>((ready, fail) => {
        finished = withTempDatabase(async (created) => {
          db = created;
          ready();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
        finished.catch(fail);
      });
      await ensureBucket(storage as NonNullable<typeof storage>);
      world = await seedMcpWorld(db);

      const port = await freePort();
      base = `http://127.0.0.1:${port}`;
      const s3 = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name.startsWith('S3_')),
      );
      server = spawn(process.execPath, [at('dist/main.js')], {
        cwd: folder,
        env: {
          ...s3,
          PATH: process.env.PATH,
          DATABASE_URL: db.pool.options.connectionString,
          APP_URL: base,
          PORT: String(port),
          MCP_ENABLED: 'true',
          OAUTH_SIGNING_KEY: randomBytes(48).toString('base64url'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await new Promise<void>((ready, fail) => {
        const read = (chunk: Buffer) => {
          serverOutput += chunk.toString();
          if (serverOutput.includes('server listening on port')) ready();
        };
        server.stdout?.on('data', read);
        server.stderr?.on('data', read);
        server.once('exit', (code) => fail(new Error(`server stopped (${code}): ${serverOutput}`)));
      });
    }, 180_000);

    afterAll(async () => {
      for (const client of clients.splice(0)) await client.close();
      if (server && server.exitCode === null) {
        const gone = new Promise((resolve) => server.once('exit', resolve));
        server.kill('SIGTERM');
        await gone;
      }
      release?.();
      await finished;
      await rm(folder, { recursive: true, force: true });
    }, 60_000);

    /** A client over the network; `seen` collects the HTTP status of every answer. */
    async function connect(secret: string, opts: { legacy?: boolean; seen?: number[] } = {}) {
      const client = await connectMcp(
        {
          fetch: async (request) => {
            const response = await fetch(request);
            opts.seen?.push(response.status);
            return response;
          },
        },
        secret,
        { legacy: opts.legacy, url: `${base}/mcp` },
      );
      clients.push(client);
      return client;
    }

    /** Lets the 60-second window of everything sent so far count as closed, and publishes it. */
    const publish = () =>
      releaseDue(db.orm, {
        now: () => new Date(Date.now() + 61_000),
        workspaceId: world.w1.workspaceId,
      });

    it('a personal token: me, on the current protocol and after the legacy initialize', async () => {
      for (const legacy of [false, true]) {
        const client = await connect(world.people.member.secret, { legacy });
        const me = ok(await callTool(client, 'me'));
        expect(JSON.stringify(me)).toContain(world.people.member.memberId);
        expect((await client.listTools()).tools).toHaveLength(28);
      }
    });

    it('every handoff operation, over the network', async () => {
      const owner = await connect(world.people.owner.secret);
      const member = await connect(world.people.member.secret);
      const to = world.people.member.memberId;

      // attachment_upload_url, then the form it answers, posted to the real storage.
      const bytes = new TextEncoder().encode('Read me, please.');
      const staged = ok(
        await callTool(owner, 'attachment_upload_url', {
          path: 'doc/readme.txt',
          size: bytes.length,
        }),
      );
      const form = new FormData();
      for (const [name, value] of Object.entries(staged.upload.fields as Record<string, string>)) {
        form.append(name, value);
      }
      form.append('file', new Blob([bytes]), 'readme.txt');
      const uploaded = await fetch(staged.upload.url, { method: 'POST', body: form });
      expect(uploaded.status).toBe(204);

      const send = async (title: string, more: Record<string, unknown> = {}) =>
        ok(await callTool(owner, 'handoff_send', { to: [to], title, body: 'The text.', ...more }))
          .handoff as { ref: string; id: string };
      const first = await send('Over the network', { attachments: [staged.fileId] });
      await publish();

      const inbox = ok(await callTool(member, 'handoff_inbox'));
      expect(inbox.items.map((i: { id: string }) => i.id)).toContain(first.id);
      const sent = ok(await callTool(owner, 'handoff_sent'));
      expect(sent.items.map((i: { id: string }) => i.id)).toContain(first.id);
      const taken = ok(await callTool(member, 'handoff_get', { handoff: first.ref }));
      expect(taken.handoff).toMatchObject({ body: 'The text.', myStatus: 'downloaded' });
      expect(ok(await callTool(member, 'handoff_read_file', { file: staged.fileId }))).toEqual({
        path: 'doc/readme.txt',
        text: 'Read me, please.',
        truncated: false,
      });
      expect(
        ok(await callTool(member, 'handoff_set_status', { handoff: first.ref, status: 'working' }))
          .status,
      ).toBe('working');
      ok(await callTool(owner, 'handoff_nudge', { handoff: first.ref, recipient: to }));
      expect(
        await callTool(owner, 'handoff_nudge', { handoff: first.ref, recipient: to }),
      ).toMatchObject({ isError: true, data: { error: 'nudge_too_soon' } });
      ok(await callTool(owner, 'handoff_close_for', { handoff: first.ref }));

      const second = await send('To be cancelled');
      await publish();
      expect(ok(await callTool(owner, 'handoff_cancel', { handoff: second.ref }))).toEqual({
        cancelled: true,
      });
      expect(await callTool(member, 'handoff_get', { handoff: second.ref })).toMatchObject({
        isError: true,
        data: { error: 'not_found' },
      });

      const team = ok(await callTool(member, 'team_list'));
      expect(team.people.map((p: { id: string }) => p.id)).toContain(to);
      expect(ok(await callTool(member, 'team_load')).people.length).toBeGreaterThan(0);
      const report = ok(await callTool(member, 'handoff_report', { period: 'days', days: 3 }));
      expect(report.totals.sent).toBeGreaterThanOrEqual(1);
    });

    it('a revoked token mid-run gets 401 and the client’s next call too', async () => {
      const secret = await makeMcpToken(db, {
        member: 'member',
        scopes: ['read'],
        workspace: world.w1,
        name: 'Revoked mid-run',
      });
      const seen: number[] = [];
      const client = await connect(secret, { seen });
      ok(await callTool(client, 'me'));
      await db.orm
        .update(memberToken)
        .set({ revokedAt: new Date() })
        .where(eq(memberToken.tokenHash, hashToken(secret)));

      for (let call = 0; call < 2; call += 1) {
        seen.length = 0;
        await expect(callTool(client, 'me')).rejects.toThrow();
        expect(seen).toEqual([401]);
      }
    });

    describe('the local companion, installed from the file the server hands out', () => {
      let program = '';

      beforeAll(async () => {
        const served = await fetch(`${base}/mcp/companion.tgz`);
        expect(served.status).toBe(200);
        await writeFile(at('companion.tgz'), Buffer.from(await served.arrayBuffer()));
        run(
          'npm',
          [
            'install',
            '--global',
            `--prefix=${at('prefix')}`,
            '--offline',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            at('companion.tgz'),
          ],
          { ...process.env, npm_config_cache: at('npm-cache') },
        );
        program = at('prefix/bin/torch-companion');
      }, 60_000);

      async function companion(secret: string, cwd: string) {
        const client = new Client({ name: 'Example client', version: '1.0.0' });
        await client.connect(
          new StdioClientTransport({
            command: program,
            cwd,
            env: {
              // The program starts `node` from the path: the one that runs this test.
              PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
              COMPANION_SERVER_URL: base,
              COMPANION_TOKEN: secret,
              COMPANION_ROOTS: cwd,
              COMPANION_SAVE_DIR: cwd,
            },
            stderr: 'ignore',
          }),
        );
        clients.push(client);
        return client;
      }

      it('sends a folder after showing its list, and saves it on the other side', async () => {
        const contents = { 'plan.md': '# Plan\n\nInvented.\n', 'data/rows.csv': 'a,b\n1,2\n' };
        for (const [path, content] of Object.entries(contents)) {
          await mkdir(dirname(at('mine/notes', path)), { recursive: true });
          await writeFile(at('mine/notes', path), content);
        }
        // A file that must never leave the computer (the name is what decides).
        await writeFile(at('mine/notes/.env'), 'INVENTED=1\n');
        await mkdir(at('theirs'), { recursive: true });

        const sender = await companion(world.people.member.secret, at('mine'));
        const args = {
          to: [world.people.owner.memberId],
          title: 'A folder from this computer',
          body: 'Two files.',
          files: [at('mine/notes')],
        };
        const sentBefore = ok(await callTool(sender, 'handoff_sent')).items.length;

        const listed = ok(await callTool(sender, 'handoff_send', args));
        expect(listed.handoff).toBeUndefined();
        expect(listed.listing.count).toBe(2);
        expect(listed.listing.leftOut.map((l: { path: string }) => l.path).join()).toContain(
          '.env',
        );
        expect(ok(await callTool(sender, 'handoff_sent')).items.length).toBe(sentBefore);

        const sent = ok(
          await callTool(sender, 'handoff_send', { ...args, files_confirm: listed.files_confirm }),
        );
        expect(sent.files.sent).toHaveLength(2);
        await publish();

        const receiver = await companion(world.people.owner.secret, at('theirs'));
        const saved = ok(
          await callTool(receiver, 'handoff_get', {
            handoff: sent.handoff.ref,
            save_to: 'package',
          }),
        );
        expect(saved.saved.failed).toEqual([]);
        expect(saved.files.map((f: { url: unknown }) => f.url)).toEqual([null, null]);
        expect(await readFile(at('theirs/package/notes/plan.md'), 'utf8')).toBe(
          contents['plan.md'],
        );
        expect(await readFile(at('theirs/package/notes/data/rows.csv'), 'utf8')).toBe(
          contents['data/rows.csv'],
        );
        const everything = await readdir(at('theirs/package'), { recursive: true });
        expect(everything.join()).not.toContain('.env');
      }, 60_000);
    });

    it('no line the server wrote holds a token', () => {
      expect(serverOutput).not.toMatch(/trch[a-z]?_[A-Za-z0-9_-]{10,}/);
      for (const person of Object.values(world.people)) {
        expect(serverOutput).not.toContain(person.secret);
      }
    });
  },
);
