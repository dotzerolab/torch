// The gates of a move, asked of the whole of it through the routes: a run with nothing new writes nothing; what was done
// here survives the runs that follow; a server process killed at the worst moments leaves a move that another finishes
// with the same result; and two server processes on one database do not do each other's work.
import { type ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  comment,
  embeddedFile,
  issue,
  issueLabel,
  label,
  team,
  workflowState,
} from '@torch/shared/db/schema';
import type { ImportNotesPage, ImportRunView } from '@torch/shared/import-access';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readStorageConfig } from '../files/config.ts';
import { createS3Storage, ensureBucket, type FileStorage } from '../files/storage.ts';
import { smallWorld } from '../test/linear/fixtures.ts';
import type { ChildJob, Stop } from '../test/linear/import-child.ts';
import { type Move, startMove } from '../test/linear/move.ts';
import { contentDump, type World, writeFingerprint } from '../test/linear/write-run.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { importedId } from './ids.ts';

const databaseUrl = process.env.DATABASE_URL;
const storageConfig = process.env.S3_ENDPOINT ? readStorageConfig(process.env) : null;
if (!storageConfig)
  console.warn('[import/exit-gates.test] SKIPPED the killed-server tests: S3_ENDPOINT is not set.');

const CHOSEN = ['team-eng', 'team-ops', 'team-lab', 'team-old'];

describe.skipIf(!databaseUrl)('the runs that follow a move (Postgres)', () => {
  const database = useSharedDatabase();
  let m: Move | undefined;
  afterEach(async () => {
    await m?.stop();
    m = undefined;
  });

  /** Every table but the import's own and the sessions, which slide as they are used. */
  async function written(move: Move) {
    const all = await writeFingerprint(move.orm);
    delete all.session;
    return all;
  }
  const changedSince = async (move: Move, before: Record<string, string>) => {
    const after = await written(move);
    return Object.keys(after).filter((table) => after[table] !== before[table]);
  };

  it('a run with nothing new, here or there, writes nothing and stores nothing', async () => {
    m = await startMove(database());
    await m.move(m.options(CHOSEN));
    const before = await written(m);
    const stored = m.storage.keys().sort();
    await m.move(m.options(CHOSEN));
    expect(await changedSince(m, before)).toEqual([]);
    expect(m.storage.keys().sort()).toEqual(stored);
  }, 600_000);

  it('work done here survives two more runs, and what was changed at both ends is listed each time', async () => {
    m = await startMove(database());
    const move = m;
    await move.move(move.options(CHOSEN));
    const { orm, w, base, fake } = move;

    const [eng] = await orm
      .select({ id: team.id })
      .from(team)
      .where(and(eq(team.workspaceId, w), eq(team.key, 'ENG')));
    const numbered = async (number: number) => {
      const [row] = await orm
        .select()
        .from(issue)
        .where(and(eq(issue.teamId, eng?.id as string), eq(issue.number, number)));
      if (!row) throw new Error(`no ENG-${number}`);
      return row;
    };
    const labelsOf = async (issueId: string) =>
      (
        await orm
          .select({ name: label.name })
          .from(issueLabel)
          .innerJoin(label, eq(label.id, issueLabel.labelId))
          .where(eq(issueLabel.issueId, issueId))
      )
        .map((r) => r.name)
        .sort();
    const there = (title: string) => {
      const found = fake.world.issues.find((i) => i.title === title);
      if (!found) throw new Error(`no issue "${title}" in the source`);
      return found;
    };

    // ---- done here
    const crash = await numbered(7);
    expect(crash.title).toBe('Fix crash on empty basket');
    expect(await labelsOf(crash.id)).toEqual(['Bug', 'Customer']);
    const [customer] = await orm
      .select({ id: label.id })
      .from(label)
      .where(and(eq(label.workspaceId, w), eq(label.name, 'Customer')));
    const edited = await move.call('owner', 'PATCH', `${base}/issues/${crash.id}`, {
      title: 'Retitled here',
      description: 'Rewritten here.',
      removeLabelIds: [customer?.id],
    });
    expect({ status: edited.status, body: edited.text }).toMatchObject({ status: 200 });
    const [said] = await orm
      .select()
      .from(comment)
      .where(and(eq(comment.workspaceId, w), eq(comment.body, 'Root comment 0 on ENG-1.')));
    const reworded = await move.call('member', 'PATCH', `${base}/comments/${said?.id}`, {
      body: 'Reworded here.',
    });
    expect({ status: reworded.status, body: reworded.text }).toMatchObject({ status: 200 });
    const old = await numbered(9);
    const archived = await move.call('owner', 'POST', `${base}/issues/${old.id}/archive`, {});
    expect({ status: archived.status, body: archived.text }).toMatchObject({ status: 200 });

    // ---- done there
    Object.assign(there('Fix crash on empty basket'), { title: 'Retitled there' });
    const moved = there('Build the picking list');
    Object.assign(moved, { stateId: 'st-eng-review' });

    const holds = async () => {
      const now = await numbered(7);
      expect([now.title, now.description]).toEqual(['Retitled here', 'Rewritten here.']);
      expect(await labelsOf(crash.id)).toEqual(['Bug']);
      const [state] = await orm
        .select({ name: workflowState.name })
        .from(workflowState)
        .where(eq(workflowState.id, (await numbered(3)).stateId));
      expect(state?.name).toBe('In Review');
      const [after] = await orm
        .select({ body: comment.body })
        .from(comment)
        .where(eq(comment.id, said?.id as string));
      expect(after?.body).toBe('Reworded here.');
      expect((await numbered(9)).archivedAt).not.toBeNull();
    };
    const conflictsOf = async (runId: string) => {
      const res = await move.call(
        'owner',
        'GET',
        `${base}/import/runs/${runId}/notes?code=conflict`,
      );
      expect(res.status).toBe(200);
      return res.json<ImportNotesPage>().notes.map((n) => [n.identifier, n.data.field]);
    };

    const second = await move.move(move.options(CHOSEN));
    await holds();
    expect(await conflictsOf(second.done.run.id)).toEqual([['ENG-7', 'title']]);
    const before = await written(move);
    const third = await move.move(move.options(CHOSEN));
    await holds();
    expect(await changedSince(move, before)).toEqual([]);
    expect(await conflictsOf(third.done.run.id)).toEqual([['ENG-7', 'title']]);
  }, 600_000);
});

type Child = {
  process: ChildProcess;
  lines: Record<string, unknown>[];
  /** What it wrote on its error output, for the message of a failure. */
  errors: () => string;
  ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Resolves with the first line that has this property. */
  line(property: string): Promise<Record<string, unknown>>;
};

function startChild(job: ChildJob): Child {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../test/linear/import-child.ts', import.meta.url))],
    {
      env: { ...process.env, IMPORT_CHILD: JSON.stringify(job) },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const lines: Record<string, unknown>[] = [];
  const waiting: { property: string; found: (line: Record<string, unknown>) => void }[] = [];
  let pending = '';
  let errors = '';
  child.stdout?.on('data', (chunk) => {
    pending += String(chunk);
    const whole = pending.split('\n');
    pending = whole.pop() ?? '';
    for (const text of whole) {
      if (!text.startsWith('{')) continue;
      const line = JSON.parse(text) as Record<string, unknown>;
      lines.push(line);
      for (const w of waiting) if (w.property in line) w.found(line);
    }
  });
  child.stderr?.on('data', (chunk) => {
    errors += String(chunk);
  });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on('close', (code, signal) => resolve({ code, signal })),
  );
  return {
    process: child,
    lines,
    errors: () => errors,
    ended,
    line: (property) =>
      new Promise((resolve, reject) => {
        const seen = lines.find((l) => property in l);
        if (seen) return resolve(seen);
        waiting.push({ property, found: resolve });
        void ended.then((how) =>
          reject(
            new Error(`the child ended (${JSON.stringify(how)}) without "${property}": ${errors}`),
          ),
        );
      }),
  };
}

describe.skipIf(!databaseUrl || !storageConfig)(
  'server processes that are killed (Postgres and S3)',
  () => {
    const database = useSharedDatabase();
    let storage: FileStorage;
    const moves: Move[] = [];
    const children: Child[] = [];
    /** What one process that is never stopped leaves: every other ending is held against it. */
    let clean: Record<string, string>;

    beforeAll(async () => {
      await ensureBucket(storageConfig as NonNullable<typeof storageConfig>);
      storage = createS3Storage(storageConfig as NonNullable<typeof storageConfig>);
    });
    afterEach(async () => {
      // Only the processes this file started, and only those still there.
      for (const child of children.splice(0))
        if (child.process.exitCode === null && child.process.signalCode === null)
          child.process.kill('SIGKILL');
      for (const move of moves.splice(0)) await move.stop();
    });

    const world = () => smallWorld();

    /** A move whose dry run is done and whose import waits for a server to work on it. */
    async function waiting(): Promise<{ move: Move; runId: string; job: ChildJob }> {
      const move = await startMove(database(), world(), { storage });
      moves.push(move);
      await move.connect();
      const choice = move.options(CHOSEN);
      const dry = await move.run('dry_run', choice);
      const started = await move.call('owner', 'POST', `${move.base}/import/runs`, {
        kind: 'import',
        options: choice,
        dryRunId: dry.run.id,
      });
      expect(started.status).toBe(201);
      const runId = started.json<{ run: ImportRunView }>().run.id;
      const local = move.fake.http.localTest;
      const job: ChildJob = {
        databaseUrl: (move.db.pool.options as { connectionString: string }).connectionString,
        secretsKey: Buffer.from(move.secrets.key as Uint8Array).toString('base64url'),
        maxFileBytes: move.secrets.maxFileBytes,
        maxTotalBytes: move.secrets.maxTotalBytes,
        http: {
          apiUrl: move.fake.http.apiUrl,
          ca: local?.ca as string,
          port: local?.port as number,
          host: move.fake.http.fileHosts[0] as string,
        },
        runIds: [runId],
      };
      return { move, runId, job };
    }

    const run = (job: ChildJob) => {
      const child = startChild(job);
      children.push(child);
      return child;
    };

    async function finishes(child: Child) {
      const how = await child.ended;
      expect({ ...how, errors: child.errors() }).toMatchObject({ code: 0 });
    }

    /** What is stored, comparable between two workspaces, and the check that every finished file is whole. */
    async function left(move: Move, runId: string): Promise<Record<string, string>> {
      const detail = await move.readRun(runId);
      expect([detail.run.status, detail.run.errorCode]).toEqual(['done', null]);
      const files = await move.orm
        .select()
        .from(embeddedFile)
        .where(and(eq(embeddedFile.workspaceId, move.w), eq(embeddedFile.status, 'ready')));
      expect(files.length).toBeGreaterThanOrEqual(5);
      for (const file of files)
        expect((await storage.head(file.storageKey as string))?.size, file.sourceKey).toBe(
          file.sizeBytes,
        );

      const source = move.fake.world;
      const items = (
        [
          ['user', source.users],
          ['team', source.teams],
          ['state', source.states],
          ['label', source.labels],
          ['cycle', source.cycles],
          ['project', source.projects],
          ['milestone', source.milestones],
          ['project_update', source.projectUpdates],
          ['initiative', source.initiatives],
          ['document', source.documents],
          ['issue', source.issues],
          ['relation', source.relations],
          ['comment', source.comments],
          ['link', source.attachments],
          ['view', source.views],
          ['template', source.templates],
        ] as const
      ).flatMap(([kind, records]) => records.map((r) => ({ kind, external_id: r.id })));
      const dump = await contentDump(
        {
          db: move.db,
          workspaceId: move.w,
          runId: '00000000-0000-4000-8000-000000000000',
          staged: { run: { fixture: move.fixture } },
          id: (kind: Parameters<typeof importedId>[1], externalId: string) =>
            importedId(move.w, kind, externalId),
        } as unknown as World,
        { items, aliases: new Map([[move.idOf('linearGuest'), 'here:gus']]) },
      );
      return Object.fromEntries(
        Object.entries(dump).map(([table, rows]) => [
          table,
          rows
            // A moment of the run (the source's are all of 2025), and a name made from a text that holds ids of here.
            .replace(/20(2[6-9]|[3-9]\d)-\d\d-\d\d[T ][0-9:.]+(\+00:00|Z)?/g, '<now>')
            .replace(/text:[0-9a-f]{64}/g, 'text:#')
            // The two runs are made at one moment of the frozen clock, so which is listed first is chance; and the
            // handle of the member the harness adds ends in random letters.
            .replace(/run:\d/g, 'run:#')
            .replace(/member-[0-9a-f]{8}/g, 'member-#')
            .split('\n')
            .sort()
            .join('\n'),
        ]),
      );
    }

    function expectClean(got: Record<string, string>, label: string) {
      for (const table of new Set([...Object.keys(clean), ...Object.keys(got)])) {
        const a = new Set((clean[table] ?? '').split('\n'));
        const b = new Set((got[table] ?? '').split('\n'));
        expect({
          label,
          table,
          onlyClean: [...a].filter((line) => !b.has(line)).slice(0, 3),
          onlyHere: [...b].filter((line) => !a.has(line)).slice(0, 3),
          rows: (got[table] ?? '').split('\n').length,
        }).toEqual({
          label,
          table,
          onlyClean: [],
          onlyHere: [],
          rows: (clean[table] ?? '').split('\n').length,
        });
      }
    }

    it('one process, never stopped, ends the move', async () => {
      const { move, runId, job } = await waiting();
      await finishes(run(job));
      clean = await left(move, runId);
      expect(Object.keys(clean).length).toBeGreaterThan(20);
    }, 120_000);

    const stops: [string, Stop][] = [
      ['between two reads of the source', { phase: 'fetch', at: 'save', n: 3, how: 'kill' }],
      ['inside a batch of the write', { phase: 'write', at: 'save', n: 4, how: 'kill' }],
      ['after a batch of the write', { phase: 'write', at: 'after', n: 9, how: 'kill' }],
      ['after the last batch, before publishing', { phase: 'write', at: 'end', n: 1, how: 'kill' }],
      ['inside the publishing of a team', { phase: 'publish', at: 'save', n: 2, how: 'kill' }],
      ['after a team is published', { phase: 'publish', at: 'after', n: 1, how: 'kill' }],
      ['during the upload of a file', { phase: 'files', at: 'upload', n: 1, how: 'kill' }],
      ['during the upload of a later file', { phase: 'files', at: 'upload', n: 4, how: 'kill' }],
      ['while the run is closed', { phase: 'close', at: 'after', n: 1, how: 'kill' }],
    ];

    it.each(stops)(
      'killed %s, and started again: the same result',
      async (label, stop) => {
        const { move, runId, job } = await waiting();
        const first = run({ ...job, stop });
        const how = await first.ended;
        // It died of the signal, at the place asked for: a test that kills nothing would pass for nothing.
        expect({ ...how, errors: first.errors() }).toMatchObject({ signal: 'SIGKILL' });
        expect(first.lines.some((l) => 'stopping' in l)).toBe(true);
        const [open] = (
          await move.db.pool.query('select status from import_run where id = $1', [runId])
        ).rows;
        expect(open.status).toBe('running');

        await finishes(run(job));
        expectClean(await left(move, runId), label);
      },
      120_000,
    );

    it('two processes on one database: the run is worked by one of them, once', async () => {
      const { move, runId, job } = await waiting();
      const [a, b] = [run(job), run(job)];
      await Promise.all([finishes(a), finishes(b)]);
      const claims = [...a.lines, ...b.lines].filter((l) => l.event === 'claimed');
      expect(claims.map((l) => l.runId)).toEqual([runId]);
      expectClean(await left(move, runId), 'two processes');
    }, 120_000);

    it('a process that stalls past its lease is replaced, and writes nothing more when it wakes', async () => {
      const { move, runId, job } = await waiting();
      const slow = run({ ...job, stop: { phase: 'write', at: 'after', n: 3, how: 'stall' } });
      await slow.line('stopping');
      const quick = run(job);
      await finishes(quick);
      expect(quick.lines.filter((l) => l.event === 'claimed')).toHaveLength(1);
      const after = await left(move, runId);
      expectClean(after, 'taken over');

      slow.process.kill('SIGCONT');
      await finishes(slow);
      expectClean(await left(move, runId), 'after the stalled one woke');
    }, 120_000);
  },
);
