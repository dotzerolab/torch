import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { embeddedFile } from '@torch/shared/db/schema';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeStorage, type FakeStorage } from '../../files/fake-storage.ts';
import { importedFileKeyOf } from '../../files/keys.ts';
import { makeSelfSignedCertificate } from '../../oauth/test-tls.ts';
import { smallWorld } from '../../test/linear/fixtures.ts';
import { startTestRun, type TestRun } from '../../test/linear/phase-context.ts';
import { type FakeLinear, startFakeLinear } from '../../test/linear/server.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import type { ImportHttp, PhaseContext } from '../phase.ts';
import { createFilesPhase, type FilesPhaseOptions } from './phase.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[import/files/phase.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const HOST = 'uploads.linear.app';
const FAST = { waitsMs: [0, 0], sleep: async () => {} } satisfies Partial<FilesPhaseOptions>;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

describe.skipIf(!databaseUrl)('filesPhase', () => {
  const getDb = useSharedDatabase();
  const { key, cert } = makeSelfSignedCertificate([HOST]);
  const toLoopback: LookupFunction = (_host, _options, callback) =>
    callback(null, [{ address: '127.0.0.1', family: 4 }]);

  // ---- the stand-in of the source, and a server of our own for the cases it cannot make
  let fake: FakeLinear;
  let own: https.Server;
  let ownPort = 0;
  let ownHandler: (req: IncomingMessage, res: ServerResponse) => void = () => {};
  let ownHits: string[] = [];
  let tempRoot = '';
  let storage: FakeStorage;

  beforeAll(async () => {
    fake = await startFakeLinear(smallWorld(), {}, { filesTls: { key, cert } });
    own = https.createServer({ key, cert }, (req, res) => {
      ownHits.push(req.url ?? '');
      ownHandler(req, res);
    });
    await new Promise<void>((resolve) => own.listen(0, '127.0.0.1', resolve));
    ownPort = (own.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await fake.stop();
    own.closeAllConnections();
    own.close();
  });
  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'files-phase-'));
    storage = createFakeStorage();
    ownHits = [];
  });
  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  const httpTo = (port: number): ImportHttp => ({
    apiUrl: fake.url,
    fileHosts: [HOST],
    localTest: { ca: cert, lookup: toLoopback, port, hosts: [HOST] },
  });

  async function world(over: Partial<FilesPhaseOptions> = {}, port = fake.filesPort) {
    const db = getDb();
    const run = await startTestRun(db, fake);
    const ws = run.fixture.workspaceId;
    const issueId = run.fixture.issues.eng[0]?.id as string;
    let n = 0;
    const add = async (
      name: string,
      extra: Partial<typeof embeddedFile.$inferInsert> = {},
    ): Promise<string> => {
      n += 1;
      const [row] = await db.orm
        .insert(embeddedFile)
        .values({
          workspaceId: ws,
          ownerType: 'issue',
          ownerId: issueId,
          sourceKey: `https://${HOST}/${name}`,
          ...extra,
        })
        .returning({ id: embeddedFile.id });
      void n;
      return (row as { id: string }).id;
    };
    const phase = createFilesPhase({
      textOf: async () => null,
      tempRoot,
      ...FAST,
      ...over,
    });
    const context = (extra: Partial<PhaseContext> = {}) =>
      run.context({ http: httpTo(port), storage, ...extra });
    const call = async (extra: Partial<PhaseContext> = {}) => phase(await context(extra));
    const rows = () =>
      db.orm
        .select()
        .from(embeddedFile)
        .where(eq(embeddedFile.workspaceId, ws))
        .orderBy(embeddedFile.sourceKey);
    const row = async (id: string) =>
      (await db.orm.select().from(embeddedFile).where(eq(embeddedFile.id, id)))[0];
    return { db, run, ws, add, call, context, rows, row, phase };
  }
  const leftovers = () => readdirSync(tempRoot);
  const codes = async (run: TestRun) => (await run.notes()).map((n) => n.code);

  it('every file of the small world is ready or listed, and the text kept as a file is stored too', async () => {
    const w = await world({
      textOf: async () => '# A long text\n',
      limits: { maxFileBytes: 10 * 1024 * 1024, maxTotalBytes: 1e9 },
    });
    const ids = {
      pixel: await w.add('pixel.png'),
      svg: await w.add('logo.svg'),
      pdf: await w.add('spec.pdf'),
      html: await w.add('x.png'),
      gone: await w.add('gone.png'),
      big: await w.add('demo.mp4'),
      text: await w.add('ignored', { sourceKey: `text:${'a'.repeat(64)}`, fileName: 'long.md' }),
    };

    await w.call();

    const ready = async (id: string) => {
      const r = await w.row(id);
      expect(r?.status, id).toBe('ready');
      return r;
    };
    expect(await ready(ids.pixel)).toMatchObject({
      contentType: 'image/png',
      fileName: 'pixel.png',
    });
    expect(await ready(ids.svg)).toMatchObject({ contentType: 'application/octet-stream' });
    expect(await ready(ids.pdf)).toMatchObject({ contentType: 'application/octet-stream' });
    expect(await ready(ids.html)).toMatchObject({ contentType: 'application/octet-stream' });
    expect(await ready(ids.text)).toMatchObject({ fileName: 'long.md', sizeBytes: 14 });
    expect(await w.row(ids.gone)).toMatchObject({ status: 'failed', errorCode: 'not_found' });
    expect(await w.row(ids.big)).toMatchObject({ status: 'failed', errorCode: 'too_large' });
    // One object per ready row, under its own key.
    expect(storage.keys().sort()).toEqual(
      [ids.pixel, ids.svg, ids.pdf, ids.html, ids.text]
        .map((id) => importedFileKeyOf(w.ws, id))
        .sort(),
    );
    const notes = await w.run.notes();
    expect(notes.map((n) => n.code).sort()).toEqual(['file_failed', 'file_too_large']);
    expect(notes.find((n) => n.code === 'file_failed')?.data).toMatchObject({ code: 'not_found' });
    expect((await w.run.state()).progress).toMatchObject({
      files: { ready: 5, pending: 0, failed: 2 },
    });
    expect(leftovers()).toEqual([]);
  });

  it('a ready file is never downloaded again', async () => {
    const w = await world();
    await w.add('pixel.png');
    await w.call();
    const requests = fake.fileRequests.length;
    expect(requests).toBeGreaterThan(0);

    await w.call();

    expect(fake.fileRequests.length).toBe(requests);
  });

  it('a failed file is tried again at the next run, and a second failure of the same kind writes nothing to its row', async () => {
    const w = await world();
    const id = await w.add('late.png');
    await w.call();
    const first = await w.row(id);
    expect(first).toMatchObject({ status: 'failed', errorCode: 'not_found' });
    const version = async () =>
      (await w.db.orm.execute(sql`select xmin::text as x from embedded_file where id = ${id}`))
        .rows[0];
    const before = await version();

    await w.call();
    expect(await version()).toEqual(before);

    const linear = fake.world;
    linear.files.push({ name: 'late.png', contentType: 'image/png', body: PNG });
    try {
      await w.call();
    } finally {
      linear.files.pop();
    }
    expect(await w.row(id)).toMatchObject({ status: 'ready', errorCode: null });
  });

  it('killed between put and the row update: the next call ends ready, one object per file', async () => {
    const w = await world();
    const id = await w.add('pixel.png');
    let killed = false;
    const orm = new Proxy(w.db.orm, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === 'update') {
          return (table: unknown) => {
            if (table === embeddedFile && !killed) {
              killed = true;
              throw new Error('killed');
            }
            return (value as (t: unknown) => unknown).call(target, table);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await expect(w.call({ orm })).rejects.toThrow('killed');
    expect(await w.row(id)).toMatchObject({ status: 'pending' });
    expect(storage.keys()).toEqual([importedFileKeyOf(w.ws, id)]);
    expect(leftovers()).toEqual([]);

    await w.call();

    expect(await w.row(id)).toMatchObject({ status: 'ready' });
    expect(storage.keys()).toEqual([importedFileKeyOf(w.ws, id)]);
  });

  it('the same address in two texts is downloaded once and stored once per row, and one removal leaves the other', async () => {
    const w = await world();
    const a = await w.add('pixel.png');
    const b = await w.add('pixel.png', { ownerId: crypto.randomUUID() });
    const before = fake.fileRequests.length;

    await w.call();

    expect(fake.fileRequests.length - before).toBe(1);
    const [ra, rb] = [await w.row(a), await w.row(b)];
    expect(ra?.status).toBe('ready');
    expect(rb?.status).toBe('ready');
    expect(ra?.storageKey).not.toBe(rb?.storageKey);
    await storage.remove(ra?.storageKey as string);
    expect((await storage.head(rb?.storageKey as string))?.size).toBe(PNG.length);
  });

  it('aborts within one second of cancel, with nothing left on disk', async () => {
    ownHandler = (_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(100));
    };
    const w = await world({ download: { idleMs: 30_000 } }, ownPort);
    await w.add('stall-1');
    await w.add('stall-2');
    const controller = new AbortController();
    const pending = w.call({ signal: controller.signal });
    pending.catch(() => {});
    await vi.waitFor(() => expect(ownHits.length).toBeGreaterThanOrEqual(2));
    const at = Date.now();
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(Date.now() - at).toBeLessThan(1000);
    expect(leftovers()).toEqual([]);
    expect((await w.rows()).map((r) => r.status)).toEqual(['pending', 'pending']);
  });

  it('a wait for a retry ends at once on cancel', async () => {
    ownHandler = (_req, res) => void res.writeHead(500).end();
    const controller = new AbortController();
    const w = await world(
      {
        waitsMs: [60_000, 60_000],
        sleep: (ms, signal) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(signal.reason);
            });
          }),
      },
      ownPort,
    );
    await w.add('busy');
    const pending = w.call({ signal: controller.signal });
    pending.catch(() => {});
    await vi.waitFor(() => expect(ownHits.length).toBe(1));
    const at = Date.now();
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(Date.now() - at).toBeLessThan(1000);
  });

  // ---- temporary failures

  it('a temporary failure is tried up to 3 times and then listed; the second try can win', async () => {
    let count = 0;
    ownHandler = (_req, res) => {
      count += 1;
      if (count === 1) return void res.writeHead(502).end();
      res.writeHead(200).end(PNG);
    };
    const w = await world({}, ownPort);
    const ok = await w.add('flaky.png');
    await w.call();
    expect(await w.row(ok)).toMatchObject({ status: 'ready' });
    expect(ownHits).toHaveLength(2);

    ownHits = [];
    ownHandler = (_req, res) => void res.writeHead(500).end();
    const bad = await w.add('down.png');
    await w.call();
    expect(await w.row(bad)).toMatchObject({ status: 'failed', errorCode: 'network' });
    expect(ownHits).toHaveLength(3);
  });

  it('a "try later" pauses every lane for the wait the source asked for', async () => {
    let first = true;
    ownHandler = (_req, res) => {
      if (first) {
        first = false;
        return void res.writeHead(429, { 'retry-after': '2' }).end();
      }
      res.writeHead(200).end(PNG);
    };
    const waits: number[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = await world(
      {
        sleep: async (ms) => {
          waits.push(ms);
          await gate;
        },
        lanes: 2,
      },
      ownPort,
    );
    for (let i = 0; i < 6; i++) await w.add(`f${i}.png`);

    const pending = w.call();
    await vi.waitFor(() => expect(waits.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 200));
    // Two lanes started with one request each; the one that was refused waits, and the other did not go on to a third file.
    expect(ownHits.length).toBeLessThanOrEqual(2);
    expect(waits[0]).toBe(2000);

    release();
    await pending;
    expect((await w.rows()).every((r) => r.status === 'ready')).toBe(true);
  });

  // ---- the phase ends

  it('ten refusals in a row with no success end the phase with one note, and the rest stays pending', async () => {
    ownHandler = (_req, res) => void res.writeHead(403).end();
    const w = await world({}, ownPort);
    for (let i = 0; i < 20; i++) await w.add(`f${String(i).padStart(2, '0')}.png`);

    await w.call();

    const statuses = (await w.rows()).map((r) => r.status);
    expect(statuses.filter((s) => s === 'pending').length).toBeGreaterThanOrEqual(5);
    expect(statuses.filter((s) => s === 'ready')).toEqual([]);
    const notes = await w.run.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      code: 'file_failed',
      data: { code: 'forbidden', stopped: true },
    });
  });

  it('no note of the phase holds the address of a file, and each names its object by our ids', async () => {
    const check = async (w: Awaited<ReturnType<typeof world>>) => {
      const notes = await w.run.notes();
      expect(notes.length).toBeGreaterThan(0);
      for (const n of notes) {
        const text = JSON.stringify(n);
        expect(text).not.toContain('uploads.linear.app');
        expect(text).not.toContain('https://');
        expect(n.url).toBeNull();
      }
      return notes;
    };

    // a missing file, and one that is too large
    const a = await world({ limits: { maxFileBytes: 10 * 1024 * 1024, maxTotalBytes: 1e9 } });
    const gone = await a.add('gone.png');
    const big = await a.add('demo.mp4');
    await a.call();
    const notes = await check(a);
    expect(notes.map((n) => n.data.fileId).sort()).toEqual([gone, big].sort());
    expect(
      notes.every((n) => n.data.ownerType === 'issue' && typeof n.data.ownerId === 'string'),
    ).toBe(true);

    // a refused file among successes, and the note that ends the phase
    ownHandler = (_req, res) => void res.writeHead(403).end();
    const b = await world({}, ownPort);
    for (let i = 0; i < 12; i++) await b.add(`f${i}.png`);
    await b.call();
    const ending = await check(b);
    expect(ending).toHaveLength(1);
    expect(ending[0]?.data).toMatchObject({ code: 'forbidden', stopped: true });

    const c = await world({}, ownPort);
    await c.add('one.png');
    ownHandler = (req, res) => void res.writeHead(req.url?.includes('one') ? 403 : 200).end(PNG);
    await c.call();
    const single = await check(c);
    expect(single[0]?.data).toMatchObject({ code: 'forbidden' });
    expect(single[0]?.data.fileId).toBeTruthy();

    // a text kept as a file
    const d = await world({ textOf: async () => null });
    await d.add('x', { sourceKey: `text:${'b'.repeat(64)}` });
    await d.call();
    await check(d);
  });

  it('a few refusals among successes are listed one by one and the phase goes on', async () => {
    ownHandler = (req, res) => {
      if (req.url?.includes('secret')) return void res.writeHead(403).end();
      res.writeHead(200).end(PNG);
    };
    const w = await world({}, ownPort);
    for (let i = 0; i < 5; i++) await w.add(`ok${i}.png`);
    await w.add('secret-1.png');
    await w.add('secret-2.png');

    await w.call();

    const statuses = (await w.rows()).map((r) => r.status);
    expect(statuses.filter((s) => s === 'ready')).toHaveLength(5);
    expect(statuses.filter((s) => s === 'failed')).toHaveLength(2);
    expect(await codes(w.run)).toEqual(['file_failed', 'file_failed']);
  });

  it('a failing disk ends the phase with one note and every row stays as it was', async () => {
    const w = await world({ tempRoot: join(tempRoot, 'missing', 'folder') });
    await w.add('pixel.png');
    await w.add('spec.pdf');

    await w.call();

    expect((await w.rows()).map((r) => r.status)).toEqual(['pending', 'pending']);
    const notes = await w.run.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ code: 'file_failed', data: { code: 'local', stopped: true } });
  });

  it('a storage that fails ends the phase after three tries, with one note', async () => {
    const w = await world();
    await w.add('pixel.png');
    await w.add('spec.pdf');
    storage.faults.put = true;

    await w.call();

    expect((await w.rows()).map((r) => r.status)).toEqual(['pending', 'pending']);
    const notes = await w.run.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ data: { code: 'storage', stopped: true } });
    expect(leftovers()).toEqual([]);
  });

  it('the total cap ends the phase with a note; what is left stays pending', async () => {
    ownHandler = (_req, res) =>
      void res.writeHead(200).end(Buffer.concat([PNG, Buffer.alloc(1000)]));
    const w = await world(
      { limits: { maxFileBytes: 2000, maxTotalBytes: 2500 }, lanes: 1 },
      ownPort,
    );
    for (let i = 0; i < 4; i++) await w.add(`f${i}.png`);

    await w.call();

    const statuses = (await w.rows()).map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 'ready').length).toBeGreaterThanOrEqual(1);
    expect(statuses.filter((s) => s === 'pending').length).toBeGreaterThanOrEqual(1);
    const notes = await w.run.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      code: 'file_too_large',
      data: { scope: 'run', stopped: true },
    });
  });

  it('without storage nothing is tried and the report says so', async () => {
    const w = await world();
    const id = await w.add('pixel.png');
    await w.call({ storage: undefined });
    expect(await w.row(id)).toMatchObject({ status: 'pending' });
    expect(await codes(w.run)).toEqual(['storage_off']);
  });

  it('folders a killed process left are swept when the phase starts', async () => {
    const old = join(tempRoot, 'import-files-old');
    mkdirSync(old);
    writeFileSync(join(old, 'file'), 'x');
    const longAgo = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(old, longAgo, longAgo);
    const w = await world();

    await w.call();

    expect(existsSync(old)).toBe(false);
  });

  it('only rows of its own workspace are touched', async () => {
    const w = await world();
    const other = await world();
    const mine = await w.add('pixel.png');
    const theirs = await other.add('pixel.png');

    await w.call();

    expect((await w.row(mine))?.status).toBe('ready');
    expect((await w.row(theirs))?.status).toBe('pending');
  });
});
