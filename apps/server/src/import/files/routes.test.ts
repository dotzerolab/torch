import { embeddedFile } from '@torch/shared/db/schema';
import { describe, expect, it } from 'vitest';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { importedFileKeyOf } from '../../files/keys.ts';
import { openSession } from '../../test/admin-helpers.ts';
import { createAuthTestApp } from '../../test/auth-app.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[import/files/routes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('GET /api/w/:ws/files/:id', () => {
  const getDb = useSharedDatabase();

  async function setup(opts: { storage?: boolean } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const files = opts.storage === false ? undefined : createFakeStorage();
    const t = createAuthTestApp(db, { files });
    const issueId = f.issues.eng[0]?.id as string;
    const privateIssueId = f.issues.ops[0]?.id as string;
    let n = 0;
    const add = async (
      ownerId: string,
      over: Partial<typeof embeddedFile.$inferInsert> = {},
    ): Promise<string> => {
      const id = crypto.randomUUID();
      n += 1;
      await db.orm.insert(embeddedFile).values({
        id,
        workspaceId: f.workspaceId,
        ownerType: 'issue',
        ownerId,
        sourceKey: `https://uploads.linear.app/x/${n}`,
        fileName: 'photo.png',
        contentType: 'image/png',
        sizeBytes: 5,
        storageKey: importedFileKeyOf(f.workspaceId, id),
        status: 'ready',
        readyAt: new Date(),
        ...over,
      });
      return id;
    };
    const cookie = async (who: 'owner' | 'member' | 'guest') =>
      (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
    return {
      f,
      t,
      files,
      issueId,
      privateIssueId,
      add,
      member: await cookie('member'),
      guest: await cookie('guest'),
      url: (id: string) => `/api/w/${f.workspaceId}/files/${id}`,
    };
  }

  it('a ready file is a 302 to a signed address, never cached, with no referrer', async () => {
    const s = await setup();
    const id = await s.add(s.issueId);

    const res = await s.t.get(s.url(id), { cookie: s.member });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain(importedFileKeyOf(s.f.workspaceId, id));
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await res.text()).toBe('');
  });

  it('?inline=1 shows a stored raster image in the page; without it, or for another type, it downloads', async () => {
    const s = await setup();
    const image = await s.add(s.issueId);
    const other = await s.add(s.issueId, { contentType: 'application/octet-stream' });
    const disposition = async (id: string, query: string) =>
      new URL(
        (await s.t.get(`${s.url(id)}${query}`, { cookie: s.member })).headers.get('location') ?? '',
      ).searchParams.get('disposition');

    expect(await disposition(image, '?inline=1')).toBe('inline');
    expect(await disposition(image, '')).toBe('attachment');
    expect(await disposition(image, '?inline=yes')).toBe('attachment');
    expect(await disposition(other, '?inline=1')).toBe('attachment');
  });

  it('a file that has not arrived is a 302 to the source, with the same headers', async () => {
    const s = await setup();
    const id = await s.add(s.issueId, { status: 'pending', storageKey: null, fileName: null });

    const res = await s.t.get(s.url(id), { cookie: s.member });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(/^https:\/\/uploads\.linear\.app\//);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('a person who cannot see the text gets a 404 that says nothing, the same for a file that is not there', async () => {
    const s = await setup();
    const hidden = await s.add(s.privateIssueId);

    const refused = await s.t.get(s.url(hidden), { cookie: s.guest });
    const missing = await s.t.get(s.url(crypto.randomUUID()), { cookie: s.guest });
    const malformed = await s.t.get(s.url('not-an-id'), { cookie: s.guest });

    for (const res of [refused, missing, malformed]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('location')).toBeNull();
    }
    expect(await refused.json()).toEqual(await missing.json());
  });

  it('no session is a 401, and a ready file with no storage is a 503 for those who may see it', async () => {
    const s = await setup({ storage: false });
    const id = await s.add(s.issueId);
    const hidden = await s.add(s.privateIssueId);

    expect((await s.t.get(s.url(id))).status).toBe(401);
    expect((await s.t.get(s.url(id), { cookie: s.member })).status).toBe(503);
    expect((await s.t.get(s.url(hidden), { cookie: s.guest })).status).toBe(404);
  });
});
