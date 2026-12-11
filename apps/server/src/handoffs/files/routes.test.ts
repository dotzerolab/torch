import { handoffAttachment } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { listRoutes } from '../../app.ts';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { openSession } from '../../test/admin-helpers.ts';
import { createAuthTestApp } from '../../test/auth-app.ts';
import {
  createRouteProbeApp,
  createWorld,
  ENDPOINTS,
  patternOf,
  type World,
} from '../../test/endpoints.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { makeServiceTokenIn } from '../../test/service-tokens.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { releaseRow } from '../test-helpers.ts';
import { readyFile } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) console.warn('[handoffs/files/routes.test] SKIPPED: DATABASE_URL is not set.');

const FILE_CASES = ENDPOINTS.filter((c) => c.name.startsWith('handoff files: '));

describe('handoff file routes in the endpoint table', () => {
  const registered = listRoutes(createRouteProbeApp())
    .map((route) => `${route.method} ${route.path}`)
    .filter((pattern) => /\/handoff-files|\/handoffs\/:handoffId\/(files|manifest)$/.test(pattern));

  it('every handoff file route has a case, and every case is a route', () => {
    const covered = FILE_CASES.map(patternOf);
    expect(registered.filter((pattern) => !covered.includes(pattern))).toEqual([]);
    expect(covered.filter((pattern) => !registered.includes(pattern))).toEqual([]);
  });

  it('the app has the seven handoff file routes', () => {
    expect([...new Set(registered)].sort()).toEqual(
      [
        'DELETE /api/w/:workspaceId/handoff-files/:fileId',
        'GET /api/w/:workspaceId/handoff-files/:fileId/text',
        'GET /api/w/:workspaceId/handoff-files/:fileId/url',
        'GET /api/w/:workspaceId/handoffs/:handoffId/files',
        'GET /api/w/:workspaceId/handoffs/:handoffId/manifest',
        'POST /api/w/:workspaceId/handoff-files',
        'POST /api/w/:workspaceId/handoff-files/:fileId/complete',
      ].sort(),
    );
  });
});

describe.skipIf(!databaseUrl)('handoff file routes over HTTP', () => {
  const getDb = useSharedDatabase();
  let world: World;
  beforeAll(async () => {
    world = await createWorld(getDb());
  });

  it('a valid service token on every handoff file route is 401', async () => {
    const { secret } = await makeServiceTokenIn(getDb(), world.a.workspaceId, world.a.ownerId, [
      world.a.teams.eng,
      world.a.teams.ops,
      world.a.teams.pub,
    ]);
    for (const c of FILE_CASES) {
      const own = await world.attempt(world.a, 'owner', c);
      const res = await world.send(c, own.ids, undefined, { authorization: `Bearer ${secret}` });
      expect(res, c.name).toEqual({ status: 401, error: 'unauthenticated' });
    }
  });

  it('with no session every handoff file route is 401', async () => {
    for (const c of FILE_CASES) {
      const own = await world.attempt(world.a, 'owner', c);
      const res = await world.send(c, own.ids, undefined);
      expect(res, c.name).toEqual({ status: 401, error: 'unauthenticated' });
    }
  });

  /** One workspace with a released handoff of the owner to the member carrying one text file. */
  async function setup(opts: { storage: boolean }) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const files = createFakeStorage();
    const t = createAuthTestApp(db, { files: opts.storage ? files : undefined });
    const cookie = async (who: 'owner' | 'admin' | 'member' | 'guest') =>
      (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
    const base = `/api/w/${f.workspaceId}`;
    const staged = await readyFile({ db, f }, files, 'owner', {
      path: 'notes/a.txt',
      bytes: new TextEncoder().encode('hello'),
    });
    const sent = await t.post(
      `${base}/handoffs`,
      {
        title: 'Files',
        body: '',
        recipientIds: [f.members.member.id],
        attachmentIds: [staged.id],
      },
      { cookie: await cookie('owner'), headers: { 'idempotency-key': `k-${crypto.randomUUID()}` } },
    );
    const handoffId = ((await sent.json()) as { handoff: { id: string } }).handoff.id;
    await releaseRow({ db, f }, handoffId, new Date());
    return {
      db,
      f,
      files,
      t,
      base,
      handoffId,
      fileId: staged.id,
      owner: await cookie('owner'),
      member: await cookie('member'),
    };
  }

  it('without storage: init, complete, url, text, manifest and remove answer 503; the list needs only the database', async () => {
    const s = await setup({ storage: true });
    // The same data, an app with no storage.
    const bare = createAuthTestApp(s.db);
    const base = s.base;
    const asMember = { cookie: s.member };
    const probes = [
      await bare.post(`${base}/handoff-files`, { path: 'a', size: 1 }, asMember),
      await bare.post(`${base}/handoff-files/${s.fileId}/complete`, undefined, asMember),
      await bare.request('DELETE', `${base}/handoff-files/${s.fileId}`, undefined, asMember),
      await bare.get(`${base}/handoff-files/${s.fileId}/url`, asMember),
      await bare.get(`${base}/handoff-files/${s.fileId}/text`, asMember),
      await bare.get(`${base}/handoffs/${s.handoffId}/manifest`, asMember),
    ];
    for (const res of probes) {
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe('storage_unavailable');
    }
    const list = await bare.get(`${base}/handoffs/${s.handoffId}/files`, asMember);
    expect(list.status).toBe(200);
    expect(((await list.json()) as { files: unknown[] }).files).toHaveLength(1);
  });

  it('the response of init carries no storage key beyond the presigned fields', async () => {
    const s = await setup({ storage: true });
    const res = await s.t.post(
      `${s.base}/handoff-files`,
      { path: 'docs/readme.md', size: 100, contentTypeHint: 'text/html' },
      { cookie: s.member },
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      file: Record<string, unknown>;
      upload: { fields: Record<string, string> };
    };
    expect(Object.keys(body.file).sort()).toEqual(['contentType', 'id', 'path', 'size']);
    expect(body.file.contentType).toBe('application/octet-stream');
    // The one key in the answer is the staging key the browser may write, inside the presigned fields.
    expect(body.upload.fields.key).toBe(`uploads/${s.f.workspaceId}/${body.file.id}`);
    expect(body.upload.fields['Content-Type']).toBe('application/octet-stream');
    const withoutFields = JSON.stringify({ ...body, upload: { ...body.upload, fields: {} } });
    expect(withoutFields).not.toContain('workspaces/');
    expect(withoutFields).not.toContain('uploads/');
    const [row] = await s.db.orm
      .select()
      .from(handoffAttachment)
      .where(eq(handoffAttachment.id, String(body.file.id)));
    expect(row?.storageKey).toBeDefined();
    expect(JSON.stringify(body)).not.toContain(row?.storageKey ?? 'unreachable');
  });

  it('the whole path over HTTP: upload, complete, send, read, list, text and manifest', async () => {
    const s = await setup({ storage: true });
    const start = await s.t.post(
      `${s.base}/handoff-files`,
      { path: 'src/main.txt', size: 5 },
      { cookie: s.owner },
    );
    const { file, upload } = (await start.json()) as {
      file: { id: string };
      upload: { fields: Record<string, string> };
    };
    s.files.put(
      upload.fields.key ?? '',
      new TextEncoder().encode('world'),
      'application/octet-stream',
    );
    const done = await s.t.post(`${s.base}/handoff-files/${file.id}/complete`, undefined, {
      cookie: s.owner,
    });
    expect(done.status).toBe(200);

    const sent = await s.t.post(
      `${s.base}/handoffs`,
      {
        title: 'Second',
        body: '',
        recipientIds: [s.f.members.member.id],
        attachmentIds: [file.id],
      },
      { cookie: s.owner, headers: { 'idempotency-key': `k-${crypto.randomUUID()}` } },
    );
    expect(sent.status).toBe(201);
    const second = ((await sent.json()) as { handoff: { id: string } }).handoff.id;
    await releaseRow({ db: s.db, f: s.f }, second, new Date());

    const text = await s.t.get(`${s.base}/handoff-files/${file.id}/text`, { cookie: s.member });
    expect(await text.json()).toEqual({ text: 'world', truncated: false });
    expect(text.headers.get('content-type')).toContain('application/json');
    expect(text.headers.get('x-content-type-options')).toBe('nosniff');
    expect(text.headers.get('cache-control')).toBe('no-store');
    // A refusal says it too.
    const refusedText = await s.t.get(`${s.base}/handoff-files/${crypto.randomUUID()}/text`, {
      cookie: s.member,
    });
    expect(refusedText.status).toBe(404);
    expect(refusedText.headers.get('x-content-type-options')).toBe('nosniff');
    const manifest = await s.t.get(`${s.base}/handoffs/${second}/manifest`, { cookie: s.member });
    const body = (await manifest.json()) as {
      files: { path: string; url: string }[];
      totalBytes: number;
    };
    expect(body.totalBytes).toBe(5);
    expect(body.files[0]?.path).toBe('src/main.txt');
    const url = await s.t.get(`${s.base}/handoff-files/${file.id}/url`, { cookie: s.member });
    expect(((await url.json()) as { expiresAt: string }).expiresAt).toMatch(/Z$/);
    // The sender can no longer remove it: it belongs to a handoff.
    const removed = await s.t.request('DELETE', `${s.base}/handoff-files/${file.id}`, undefined, {
      cookie: s.owner,
    });
    expect(removed.status).toBe(404);
  });

  it('a bad body is 400 and a size over the limit is 413', async () => {
    const s = await setup({ storage: true });
    const asMember = { cookie: s.member };
    const post = (body: unknown) => s.t.post(`${s.base}/handoff-files`, body, asMember);
    expect((await post({ path: '../x', size: 1 })).status).toBe(400);
    expect((await post({ path: 'a', size: 'big' })).status).toBe(400);
    expect((await post({ path: 'a', size: 1, extra: true })).status).toBe(400);
    expect((await post([1, 2])).status).toBe(400);
    expect((await post({ path: 'a', size: 104_857_601 })).status).toBe(413);
  });
});
