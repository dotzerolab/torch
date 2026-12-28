// A move as the people of the workspace make it: through the routes of the app, with the real runner behind them, the
// stand-in of the source in front and a storage in memory. Nothing is seeded into the import tables: a connection, its
// runs and the invites are made by the requests a browser would send. Every answer and every log line is kept, so a test
// can search them.
import { member, team } from '@torch/shared/db/schema';
import type {
  ImportOptions,
  ImportRunDetail,
  ImportRunKind,
  ImportRunView,
} from '@torch/shared/import-access';
import { eq, sql } from 'drizzle-orm';
import { expect, vi } from 'vitest';
import type { Db } from '../../db.ts';
import { createFakeStorage } from '../../files/fake-storage.ts';
import type { FileStorage } from '../../files/storage.ts';
import { createImportPhases } from '../../import/phases.ts';
import { createImportRunner } from '../../import/runs/runner.ts';
import { makeSelfSignedCertificate } from '../../oauth/test-tls.ts';
import { createAccessBus } from '../../sync/access-bus.ts';
import { openSession } from '../admin-helpers.ts';
import { createAuthTestApp, type RequestOptions } from '../auth-app.ts';
import { addMember, createWorkspaceFixture } from '../fixtures.ts';
import { testSecrets } from '../import-runs.ts';
import { type LinearWorld, smallWorld } from './fixtures.ts';
import { type FakeLinear, startFakeLinear } from './server.ts';

const FILES_HOST = 'uploads.linear.app';

/** The people here, by what they are. The first four have the address of a person of the source. */
export const HERE = {
  owner: 'ada.okafor@example.test',
  admin: 'ben.lindqvist@example.test',
  member: 'existing.member@example.test',
  guest: 'dev.rao@example.test',
  /** A guest of the source, a member here (the stand-in's marked world has them; the small world does not). */
  linearGuest: 'gus.tanaka@example.test',
  /** A member here with no account in the source. */
  stranger: 'sam.outsider@example.test',
} as const;
export type Who = keyof typeof HERE | 'farah' | 'unal';

export type Answer = { label: string; status: number; body: string };

export type Move = Awaited<ReturnType<typeof startMove>>;

/** The answer of a shape: the rows the database gives for exactly the query the proxy sends to the sync service. */
function shapesFrom(db: Db): typeof fetch {
  return async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const table = url.searchParams.get('table') ?? '';
    const where = url.searchParams.get('where') ?? '';
    const columns = url.searchParams.get('columns') ?? '';
    const params: string[] = [];
    for (let n = 1; url.searchParams.has(`params[${n}]`); n++)
      params.push(url.searchParams.get(`params[${n}]`) ?? '');
    const found = await db.pool.query(`select ${columns} from "${table}" where ${where}`, params);
    return Response.json(found.rows);
  };
}

export async function startMove(
  db: Db,
  world: LinearWorld = smallWorld(),
  /** A storage that other processes reach too, for the tests that have one; in memory otherwise. */
  over: { storage?: FileStorage; still?: boolean } = {},
) {
  const { orm } = db;
  const { key, cert } = makeSelfSignedCertificate([FILES_HOST]);
  const fake: FakeLinear = await startFakeLinear(
    world,
    {},
    { filesTls: { key, cert }, filesHost: FILES_HOST, still: over.still },
  );
  // Room for a 30 MB video in the small world.
  const secrets = { ...testSecrets(), maxFileBytes: 100_000_000, maxTotalBytes: 1_000_000_000 };
  const fixture = await createWorkspaceFixture(orm, {
    email: {
      owner: HERE.owner,
      admin: HERE.admin,
      member: HERE.member,
      guest: HERE.guest,
      outsider: HERE.stranger,
    },
  });
  const w = fixture.workspaceId;
  // The fixture's own teams get out of the way of the keys of the source.
  await orm.update(team).set({ key: sql`'X' || key` }).where(eq(team.workspaceId, w));
  const linearGuest = await addMember(orm, w, 'member', {
    email: HERE.linearGuest,
    name: 'Gus Here',
  });
  await orm
    .update(member)
    .set({ activatedAt: new Date('2025-01-01T00:00:00Z') })
    .where(eq(member.workspaceId, w));

  const logs: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => {
      logs.push(
        parts
          .map((p) =>
            p instanceof Error
              ? `${p.name} ${p.message} ${p.stack} ${JSON.stringify(p)} ${String(p.cause)}`
              : typeof p === 'string'
                ? p
                : JSON.stringify(p),
          )
          .join(' '),
      );
    }),
  );

  const memory = createFakeStorage();
  const shared = over.storage ?? memory;
  const accessBus = createAccessBus();
  const app = createAuthTestApp(db, {
    secrets,
    importHttp: fake.http,
    files: shared,
    accessBus,
    electric: { url: 'http://sync.example.test', secret: 'test-sync-secret' },
    fetchUpstream: shapesFrom(db),
  });
  const runner = createImportRunner({
    orm,
    secrets,
    http: fake.http,
    storage: shared,
    accessBus,
    phases: createImportPhases({
      limits: { maxFileBytes: secrets.maxFileBytes, maxTotalBytes: secrets.maxTotalBytes },
    }),
    renewEveryMs: 200,
    retryAfterMs: 0,
    stopWaitMs: 2_000,
    log: (line) => void logs.push(JSON.stringify(line)),
  });

  const ids: Partial<Record<Who, string>> = {
    owner: fixture.members.owner.id,
    admin: fixture.members.admin.id,
    member: fixture.members.member.id,
    guest: fixture.members.guest.id,
    linearGuest: linearGuest.id,
    stranger: fixture.members.outsider.id,
  };
  const cookies = new Map<Who, string>();
  const idOf = (who: Who): string => {
    const id = ids[who];
    if (!id) throw new Error(`${who} is not here yet`);
    return id;
  };
  const cookieOf = async (who: Who): Promise<string> => {
    const known = cookies.get(who);
    if (known) return known;
    const { cookie } = await openSession(orm, w, idOf(who));
    cookies.set(who, cookie);
    return cookie;
  };

  const answers: Answer[] = [];
  /** A request of this person, or of nobody; the answer is kept. */
  async function call(
    who: Who | null,
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<{ status: number; text: string; headers: Headers; json: <T>() => T }> {
    const cookie = who ? await cookieOf(who) : undefined;
    const res = await app.request(method, path, body, { cookie, ...options });
    const text = await res.text();
    answers.push({
      label: `${who ?? 'nobody'} ${method} ${path}`,
      status: res.status,
      body: `${text} ${JSON.stringify([...res.headers])}`,
    });
    return { status: res.status, text, headers: res.headers, json: <T>() => JSON.parse(text) as T };
  }

  const base = `/api/w/${w}`;

  /** The owner types the key. Every run ends by removing it, so each run of a move starts with this. */
  async function connect() {
    const res = await call('owner', 'POST', `${base}/import/connection`, {
      apiKey: fake.keys.owner,
    });
    expect({ status: res.status, body: res.text.slice(0, 200) }).toMatchObject({ status: 200 });
    return res;
  }

  const readRun = async (runId: string, who: Who = 'owner') => {
    const res = await call(who, 'GET', `${base}/import/runs/${runId}`);
    expect(res.status).toBe(200);
    return res.json<ImportRunDetail>();
  };

  /** Starts a run through the route and works it to its end with the runner; `status` is where it must end. */
  async function run(
    kind: ImportRunKind,
    options: ImportOptions,
    dryRunId?: string,
  ): Promise<ImportRunDetail> {
    const started = await call('owner', 'POST', `${base}/import/runs`, {
      kind,
      options,
      ...(dryRunId ? { dryRunId } : {}),
    });
    expect({ status: started.status, body: started.text }).toMatchObject({ status: 201 });
    const runId = started.json<{ run: ImportRunView }>().run.id;
    for (let i = 0; i < 30; i++) {
      await runner.pass();
      const detail = await readRun(runId);
      if (detail.run.status === 'done' || detail.run.status === 'failed') {
        expect({ status: detail.run.status, code: detail.run.errorCode }).toEqual({
          status: 'done',
          code: null,
        });
        return detail;
      }
    }
    throw new Error('the run did not end');
  }

  const options = (
    teamIds: readonly string[],
    over: Partial<ImportOptions> = {},
  ): ImportOptions => ({
    teamIds: [...teamIds],
    privateTeamIds: [],
    emailOverrides: {},
    workspaceDocumentsTeamId: teamIds.includes('team-eng') ? 'team-eng' : null,
    conflicts: 'keep_local',
    confirmExposure: true,
    ...over,
  });

  /** A dry run and the import that follows it, as the screen does them. */
  async function move(choice: ImportOptions) {
    await connect();
    const dry = await run('dry_run', choice);
    // A dry run keeps the key for the import that follows it.
    const done = await run('import', choice, dry.run.id);
    return { dry, done };
  }

  /** The owner invites a person into these teams and they accept: from then on `who` signs in as them. */
  async function invite(
    who: Who,
    email: string,
    teamIds: string[],
    role: 'member' | 'guest' = 'member',
  ) {
    const before = app.mailer.sent.length;
    const sent = await call('owner', 'POST', `${base}/invites`, { email, role, teamIds });
    expect({ status: sent.status, body: sent.text }).toMatchObject({ status: 201 });
    await app.waitForMail(before + 1);
    const token = /invite#token=([A-Za-z0-9_-]+)/.exec(app.mailer.sent[before]?.text ?? '')?.[1];
    const accepted = await call(null, 'POST', '/api/invites/accept', { token, name: who });
    expect({ status: accepted.status, body: accepted.text }).toMatchObject({ status: 200 });
    const [row] = await orm.select({ id: member.id }).from(member).where(eq(member.email, email));
    if (!row) throw new Error('the invited person has no row');
    ids[who] = row.id;
    cookies.delete(who);
  }

  async function stop() {
    for (const spy of spies) spy.mockRestore();
    await fake.stop();
  }

  return {
    db,
    orm,
    w,
    base,
    fake,
    fixture,
    storage: memory,
    secrets,
    app,
    runner,
    answers,
    logs,
    idOf,
    call,
    connect,
    run,
    readRun,
    options,
    move,
    invite,
    stop,
  };
}
