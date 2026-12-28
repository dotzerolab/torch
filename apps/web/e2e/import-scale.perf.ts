// `pnpm import:perf`: the move of a workspace of the size the import is made for (`TARGET` in `test/linear/big.ts`),
// three times, each in a new workspace with a new server process, while somebody goes on working. The stand-in of the
// source runs in this process, so its memory and its world are not the server's. Every number is printed, met or not.
// The budgets are for the owner's machine with a 1-minute load under 4; CI runs a smaller move with no time budget
// (`apps/server/src/import/scale.test.ts`). IMPORT_PERF_SIZE=small and IMPORT_PERF_RUNS=1 try the script itself.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, test } from '@playwright/test';
import { generateToken, hashToken } from '../../server/src/auth/tokens.ts';
import { insertWorkspaceLayout } from '../../server/src/db/seed.ts';
import { createDb, type Db } from '../../server/src/db.ts';
import { makeSelfSignedCertificate } from '../../server/src/oauth/test-tls.ts';
import {
  bigTeamIds,
  bigTeamKey,
  bigWorld,
  SMALL,
  TARGET,
} from '../../server/src/test/linear/big.ts';
import { type FakeLinear, startFakeLinear } from '../../server/src/test/linear/server.ts';
import { FIRST_SYNC_MS } from './helpers/budgets.ts';

const WEB = 'http://localhost:23200';
const PORT = 23100;
const HOST = 'uploads.linear.app';
const size = process.env.IMPORT_PERF_SIZE === 'small' ? SMALL : TARGET;
const RUNS = Number(process.env.IMPORT_PERF_RUNS ?? 3);

const BUDGET = {
  fetchMs: 5 * 60_000,
  planMs: 3 * 60_000,
  writeAndPublishMs: 10 * 60_000,
  secondRunMs: 8 * 60_000,
  memoryMb: 400,
  routeP95Ms: 300,
  remoteChangeMs: 1_000,
  coldStartMs: 3_000,
};

type Numbers = Record<string, number>;
const all: Numbers[] = [];

const percentile = (values: number[], at: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * at) - 1)] ?? Number.NaN;
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const say = (line: string) => console.info(`@import-perf ${line}`);

type Server = { process: ChildProcess; rss: { at: number; bytes: number }[]; output: string[] };

async function startServer(fake: FakeLinear, ca: string): Promise<Server> {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../../server/src/test/import-perf-server.ts', import.meta.url))],
    {
      env: {
        ...process.env,
        PORT: String(PORT),
        APP_URL: WEB,
        S3_BUCKET: process.env.E2E_S3_BUCKET || 'e2e-attachments',
        SECRETS_KEY: randomBytes(48).toString('base64url'),
        IMPORT_PERF_SOURCE: JSON.stringify({
          apiUrl: fake.http.apiUrl,
          ca,
          port: fake.filesPort,
          host: HOST,
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const server: Server = { process: child, rss: [], output: [] };
  let pending = '';
  child.stdout?.on('data', (chunk) => {
    pending += String(chunk);
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('{"rss"'))
        server.rss.push({ at: Date.now(), bytes: (JSON.parse(line) as { rss: number }).rss });
      else server.output.push(line);
    }
  });
  child.stderr?.on('data', (chunk) => server.output.push(String(chunk)));
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 300)
      throw new Error(`the server did not start: ${server.output.join('\n')}`);
    const up = await fetch(`http://localhost:${PORT}/health`).then(
      (res) => res.ok,
      () => false,
    );
    if (up) return server;
    await sleep(100);
  }
}

async function stopServer(server: Server): Promise<void> {
  if (server.process.exitCode !== null) return;
  const gone = new Promise((resolve) => server.process.once('close', resolve));
  server.process.kill('SIGKILL');
  await gone;
}

async function workspaceFor(db: Db) {
  const suffix = randomBytes(4).toString('hex');
  const layout = await db.orm.transaction((tx) =>
    insertWorkspaceLayout(tx, {
      name: `Perf ${suffix}`,
      slug: `import-perf-${suffix}`,
      // The owner here has the address of the person whose key is typed, a member of every team.
      email: {
        owner: 'ada.okafor@example.test',
        admin: `admin-${suffix}@example.test`,
        member: `member-${suffix}@example.test`,
        guest: `guest-${suffix}@example.test`,
        outsider: `outsider-${suffix}@example.test`,
      },
      issuesPerTeam: 200,
    }),
  );
  await db.pool.query('update member set activated_at = now() where workspace_id = $1', [
    layout.workspaceId,
  ]);
  const session = async (memberId: string) => {
    const token = generateToken();
    await db.pool.query(
      `insert into session (workspace_id, member_id, token_hash, expires_at)
       values ($1, $2, $3, now() + interval '1 day')`,
      [layout.workspaceId, memberId, hashToken(token)],
    );
    return token;
  };
  return {
    layout,
    owner: await session(layout.members.owner.id),
    admin: await session(layout.members.admin.id),
    member: await session(layout.members.member.id),
  };
}

async function api<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://localhost:${PORT}${path}`, {
    method,
    headers: {
      cookie: `sid=${token}`,
      origin: WEB,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/** Follows a run to its end; the milliseconds each step of it took. */
async function follow(db: Db, runId: string, onStep?: (phase: string) => void): Promise<Numbers> {
  const took: Numbers = {};
  let phase = '';
  let since = Date.now();
  for (;;) {
    const found = await db.pool.query<{ status: string; phase: string; error_code: string | null }>(
      'select status, phase, error_code from import_run where id = $1',
      [runId],
    );
    const row = found.rows[0];
    if (!row) throw new Error('the run is gone');
    const now = Date.now();
    if (row.status !== 'queued' && row.phase !== phase) {
      if (phase) took[phase] = now - since;
      phase = row.phase;
      since = now;
      onStep?.(phase);
      say(`step ${phase} starts, load ${loadavg()[0]?.toFixed(1)}`);
    }
    if (row.status === 'done') {
      took[phase] = now - since;
      return took;
    }
    if (row.status === 'failed') throw new Error(`the run failed: ${row.error_code}`);
    await sleep(100);
  }
}

async function watchTeam(browser: Browser, token: string, path: string) {
  const context = await browser.newContext({ baseURL: WEB });
  await context.addCookies([{ name: 'sid', value: token, url: WEB, httpOnly: true }]);
  const page = await context.newPage();
  await page.goto(path);
  const first = page.locator('[data-testid^="issue-title-"]').first();
  await first.waitFor({ state: 'visible', timeout: FIRST_SYNC_MS });
  return { context, page, first };
}

test.describe.configure({ mode: 'serial' });

for (let n = 1; n <= RUNS; n++) {
  test(`@import-perf run ${n} of ${RUNS}: ${size.issues} issues`, async ({ browser }) => {
    test.setTimeout(60 * 60_000);
    const numbers: Numbers = { loadAtStart: loadavg()[0] ?? 0 };
    const db = createDb(process.env.DATABASE_URL as string);
    const { key, cert } = makeSelfSignedCertificate([HOST]);
    const fake = await startFakeLinear(
      bigWorld(size),
      // The source's hourly quota is for one read an hour; four reads in a row here would measure the wait.
      { intercept: () => ({ quota: { requestsRemaining: 5_000, complexityRemaining: 3e6 } }) },
      { filesTls: { key, cert }, filesHost: HOST, still: true },
    );
    let server: Server | undefined;
    try {
      const { layout, owner, admin, member } = await workspaceFor(db);
      const base = `/api/w/${layout.workspaceId}`;
      server = await startServer(fake, cert);
      await sleep(5_000);
      const idle = server.rss.at(-1)?.bytes ?? 0;
      numbers.idleMemoryMb = idle / 1024 / 1024;

      const options = {
        teamIds: bigTeamIds(size),
        privateTeamIds: [],
        emailOverrides: {},
        workspaceDocumentsTeamId: null,
        conflicts: 'keep_local',
        confirmExposure: true,
      };
      const start = async (kind: 'dry_run' | 'import', dryRunId?: string) =>
        (
          await api<{ run: { id: string } }>(owner, 'POST', `${base}/import/runs`, {
            kind,
            options,
            ...(dryRunId ? { dryRunId } : {}),
          })
        ).run.id;
      const connect = () =>
        api(owner, 'POST', `${base}/import/connection`, { apiKey: fake.keys.owner });

      // ---- the dry run, then the move, with somebody at work in a team that is not moving
      const eng = layout.teams.eng.id;
      const watched = await watchTeam(browser, admin, '/teams/ENG');
      const shown = (await watched.first.getAttribute('data-testid')) as string;
      const watchedNumber = Number(shown.replace('issue-title-', ''));
      const found = await db.pool.query<{ id: string; number: number }>(
        'select id, number from issue where team_id = $1',
        [eng],
      );
      const issueOf = new Map(found.rows.map((r) => [r.number, r.id]));
      const watchedId = issueOf.get(watchedNumber) as string;
      const otherIds = found.rows.map((r) => r.id).filter((id) => id !== watchedId);

      await connect();
      const requestsBefore = fake.requests.length;
      const dryId = await start('dry_run');
      const dry = await follow(db, dryId);
      numbers.fetchRequests = fake.requests.length - requestsBefore;
      numbers.dryFetchMs = dry.fetch ?? 0;
      numbers.dryPlanMs = dry.plan ?? 0;

      const lists: number[] = [];
      const updates: number[] = [];
      const remote: number[] = [];
      let writing = false;
      let over = false;
      const listing = (async () => {
        while (!over) {
          const began = performance.now();
          await api(admin, 'GET', `${base}/issues?teamId=${eng}&limit=100`);
          if (writing) lists.push(performance.now() - began);
          await sleep(500);
        }
      })();
      // A person may make 60 changes a minute: one every 1.3 s.
      const updating = (async () => {
        for (let i = 0; !over; i++) {
          if (writing) {
            const began = performance.now();
            await api(owner, 'PATCH', `${base}/issues/${otherIds[i % otherIds.length]}`, {
              title: `At work ${i}`,
            });
            updates.push(performance.now() - began);
          }
          await sleep(1_300);
        }
      })();
      const watching = (async () => {
        for (let i = 0; !over; i++) {
          if (writing) {
            const title = `Seen ${i} ${randomBytes(3).toString('hex')}`;
            // Made by a third person: the one whose page is watched did nothing.
            await api(member, 'PATCH', `${base}/issues/${watchedId}`, { title });
            const committed = performance.now();
            await watched.page
              .getByTestId(`issue-title-${watchedNumber}`)
              .filter({ hasText: title })
              .waitFor({ timeout: 30_000 });
            remote.push(performance.now() - committed);
          }
          await sleep(3_000);
        }
      })();

      const importId = await start('import', dryId);
      const move = await follow(db, importId, (phase) => {
        writing = phase === 'write' || phase === 'publish';
      });
      writing = false;
      over = true;
      await Promise.all([listing, updating, watching]);
      await watched.context.close();

      numbers.fetchMs = move.fetch ?? 0;
      numbers.planMs = move.plan ?? 0;
      numbers.writeMs = move.write ?? 0;
      numbers.publishMs = move.publish ?? 0;
      numbers.writeAndPublishMs = numbers.writeMs + numbers.publishMs;
      numbers.filesMs = move.files ?? 0;
      numbers.closeMs = move.close ?? 0;
      numbers.listP95Ms = percentile(lists, 0.95);
      numbers.listSamples = lists.length;
      numbers.updateP95Ms = percentile(updates, 0.95);
      numbers.updateSamples = updates.length;
      numbers.remoteChangeP95Ms = percentile(remote, 0.95);
      numbers.remoteChangeMaxMs = Math.max(...remote);
      numbers.remoteSamples = remote.length;

      // ---- the largest team, opened by a member on a browser that never saw it
      const opened = await watchTeam(browser, owner, `/teams/${bigTeamKey(0)}`);
      numbers.coldStartMs = await opened.page.evaluate(() => performance.now());
      await opened.context.close();

      const counted = await db.pool.query<{ issues: number; comments: number; files: number }>(
        `select (select count(*)::int from issue where workspace_id = $1) as issues,
                (select count(*)::int from comment where workspace_id = $1) as comments,
                (select count(*)::int from embedded_file where workspace_id = $1 and status = 'ready') as files`,
        [layout.workspaceId],
      );
      // The 200 issues of each of the two teams of the workspace itself are there too.
      expect(counted.rows[0]).toMatchObject({
        comments: expect.any(Number),
        files: size.files + 1,
      });
      expect(counted.rows[0]?.issues).toBeGreaterThanOrEqual(size.issues + 400);

      // ---- the same again, with nothing changed at either end
      const before = Date.now();
      await connect();
      const againDry = await start('dry_run');
      await follow(db, againDry);
      await follow(db, await start('import', againDry));
      numbers.secondRunMs = Date.now() - before;

      numbers.peakMemoryAboveIdleMb =
        (Math.max(...server.rss.map((r) => r.bytes)) - idle) / 1024 / 1024;
      numbers.loadAtEnd = loadavg()[0] ?? 0;
    } finally {
      for (const [name, value] of Object.entries(numbers))
        say(`run ${n} ${name} ${value.toFixed(1)}`);
      all.push(numbers);
      const out = fileURLToPath(new URL('../test-results/import-perf/', import.meta.url));
      mkdirSync(out, { recursive: true });
      writeFileSync(
        `${out}numbers-${size === SMALL ? 'small' : 'target'}.json`,
        JSON.stringify(all, null, 2),
      );
      if (server) await stopServer(server);
      await fake.stop();
      await db.close();
    }

    // Judged last, so that every number above is printed whatever one of them says.
    for (const [name, budget] of [
      ['dryFetchMs', BUDGET.fetchMs],
      ['fetchMs', BUDGET.fetchMs],
      ['dryPlanMs', BUDGET.planMs],
      ['planMs', BUDGET.planMs],
      ['writeAndPublishMs', BUDGET.writeAndPublishMs],
      ['secondRunMs', BUDGET.secondRunMs],
      ['peakMemoryAboveIdleMb', BUDGET.memoryMb],
      ['listP95Ms', BUDGET.routeP95Ms],
      ['updateP95Ms', BUDGET.routeP95Ms],
      ['remoteChangeP95Ms', BUDGET.remoteChangeMs],
      ['coldStartMs', BUDGET.coldStartMs],
    ] as const)
      expect.soft(numbers[name], name).toBeLessThan(budget);
  });
}
