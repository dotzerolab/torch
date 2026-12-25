// Files an import copied into a text, end to end: a picture and a file in a comment of a public issue, the real server, the
// real shapes and the real storage service. The rows and the objects are written the way the import writes them (the import
// itself is tested on the server); what this checks is what a person sees, and that the server decides who may.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { readStorageConfig } from '../../server/src/files/config.ts';
import { importedFileKeyOf } from '../../server/src/files/keys.ts';
import { createS3Storage } from '../../server/src/files/storage.ts';
import { openSessionAs } from './helpers/session.ts';

/** A real picture: 640 x 360, a gradient, so a layout check has something to scale. */
function gradientPng(width: number, height: number): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = Math.round((x / width) * 200) + 30;
      row[2 + x * 3] = Math.round((y / height) * 200) + 30;
      row[3 + x * 3] = 160;
    }
    rows.push(row);
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PICTURE = gradientPng(640, 360);
const DOCUMENT = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const unique = () => crypto.randomUUID().slice(0, 8);
const harness = (params: Record<string, string>) =>
  `/e2e/harness/index.html?${new URLSearchParams(params)}`;

type Seeded = {
  workspace: string;
  engTeam: string;
  engIssue: string;
  opsIssue: string;
  pictureId: string;
  documentId: string;
  privateId: string;
  pendingId: string;
};

test.describe
  .serial('files embedded in texts', () => {
    let seeded: Seeded;
    const rowIds: string[] = [];

    test.beforeAll(async () => {
      const databaseUrl = process.env.DATABASE_URL as string;
      const db = createDb(databaseUrl);
      const folder = mkdtempSync(join(tmpdir(), 'e2e-embedded-'));
      try {
        const found = await db.pool.query<{
          key: string;
          team: string;
          issue: string;
          workspace: string;
        }>(
          `select distinct on (t.key) t.key, t.id as team, i.id as issue, w.id as workspace
             from issue i join team t on t.id = i.team_id join workspace w on w.id = i.workspace_id
            where w.slug = 'demo' and t.key in ('ENG', 'OPS')
            order by t.key, i.number`,
        );
        const eng = found.rows.find((row) => row.key === 'ENG');
        const ops = found.rows.find((row) => row.key === 'OPS');
        if (!eng || !ops) throw new Error('the demo workspace has no ENG and OPS issues');

        const config = readStorageConfig({
          ...process.env,
          S3_BUCKET: process.env.E2E_S3_BUCKET || 'e2e-attachments',
        });
        if (!config) throw new Error('e2e needs the storage service (S3_ENDPOINT)');
        const storage = createS3Storage(config);

        const add = async (input: {
          ownerIssue: string;
          name: string;
          type: string;
          bytes: Buffer;
          status?: 'ready' | 'pending';
        }): Promise<string> => {
          const id = crypto.randomUUID();
          const status = input.status ?? 'ready';
          let storageKey: string | null = null;
          if (status === 'ready') {
            const path = join(folder, id);
            writeFileSync(path, input.bytes);
            storageKey = importedFileKeyOf(eng.workspace, id);
            await storage.put({
              key: storageKey,
              path,
              size: input.bytes.length,
              contentType: input.type,
            });
          }
          await db.pool.query(
            `insert into embedded_file (id, workspace_id, owner_type, owner_id, source_key, file_name, content_type,
                                        size_bytes, storage_key, status, ready_at)
             values ($1, $2, 'issue', $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              id,
              eng.workspace,
              input.ownerIssue,
              `https://uploads.linear.app/e2e/${id}`,
              status === 'ready' ? input.name : null,
              input.type,
              status === 'ready' ? input.bytes.length : null,
              storageKey,
              status,
              status === 'ready' ? new Date() : null,
            ],
          );
          rowIds.push(id);
          return id;
        };

        seeded = {
          workspace: eng.workspace,
          engTeam: eng.team,
          engIssue: eng.issue,
          opsIssue: ops.issue,
          pictureId: await add({
            ownerIssue: eng.issue,
            name: 'roadmap.png',
            type: 'image/png',
            bytes: PICTURE,
          }),
          documentId: await add({
            ownerIssue: eng.issue,
            name: 'spec.pdf',
            type: 'application/octet-stream',
            bytes: DOCUMENT,
          }),
          privateId: await add({
            ownerIssue: ops.issue,
            name: 'private.png',
            type: 'image/png',
            bytes: PICTURE,
          }),
          pendingId: await add({
            ownerIssue: eng.issue,
            name: 'late.png',
            type: 'application/octet-stream',
            bytes: Buffer.alloc(0),
            status: 'pending',
          }),
        };
      } finally {
        rmSync(folder, { recursive: true, force: true });
        await db.close();
      }
    });

    test.afterAll(async () => {
      const db = createDb(process.env.DATABASE_URL as string);
      try {
        if (rowIds.length > 0) {
          await db.pool.query('delete from embedded_file where id = any($1::uuid[])', [rowIds]);
        }
      } finally {
        await db.close();
      }
    });

    async function writeComment(page: Page, text: string) {
      await expect(page.getByTestId('comment-thread')).toBeVisible();
      await expect(page.getByRole('textbox', { name: 'Write a comment' })).toBeEnabled();
      await page.getByRole('textbox', { name: 'Write a comment' }).fill(text);
      await page.keyboard.press('Control+Enter');
    }

    test('a picture and a file in a comment are shown from the server, and open for the people who see the issue', async ({
      browser,
      baseURL,
    }) => {
      const context = await browser.newContext({ baseURL });
      await openSessionAs(context, baseURL, 'member');
      const page = await context.newPage();
      try {
        await page.goto(harness({ view: 'issue', team: seeded.engTeam, issue: seeded.engIssue }));
        const marker = unique();
        await writeComment(
          page,
          `Imported ${marker}\n\n![the roadmap](embed:${seeded.pictureId})\n\n[spec.pdf](embed:${seeded.documentId})`,
        );

        const picture = page.getByRole('img', { name: 'the roadmap' });
        await expect(picture).toBeVisible({ timeout: 15_000 });
        await expect
          .poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
          .toBe(640);
        expect(await picture.getAttribute('src')).toBe(
          `/api/w/${seeded.workspace}/files/${seeded.pictureId}?inline=1`,
        );
        const box = await picture.boundingBox();
        expect(box?.height ?? 0).toBeLessThanOrEqual(480);

        // The address is the server's own: a redirect that is never cached and sends no referrer.
        const address = `/api/w/${seeded.workspace}/files/${seeded.pictureId}?inline=1`;
        const redirect = await page.request.get(address, { maxRedirects: 0 });
        expect(redirect.status()).toBe(302);
        expect(redirect.headers()['cache-control']).toBe('no-store');
        expect(redirect.headers()['referrer-policy']).toBe('no-referrer');
        expect(redirect.headers().location).toContain(
          importedFileKeyOf(seeded.workspace, seeded.pictureId),
        );

        // The picture opens inline; the file downloads and is never shown in the page.
        const inline = await page.request.get(address);
        expect(inline.headers()['content-type']).toContain('image/png');
        expect(inline.headers()['content-disposition']).toContain('inline');
        const link = page.getByRole('link', { name: 'spec.pdf' });
        await expect(link).toHaveAttribute('target', '_blank');
        const download = await page.request.get(
          `/api/w/${seeded.workspace}/files/${seeded.documentId}?inline=1`,
        );
        expect(download.ok()).toBe(true);
        expect(download.headers()['content-type']).toContain('application/octet-stream');
        expect(download.headers()['content-disposition']).toContain('attachment');
        expect((await download.body()).equals(DOCUMENT)).toBe(true);
      } finally {
        await context.close();
      }
    });

    test('a person who cannot see the text gets a 404 that says nothing, for a file that exists and one that does not', async ({
      browser,
      baseURL,
    }) => {
      const context = await browser.newContext({ baseURL });
      await openSessionAs(context, baseURL, 'guest');
      try {
        const own = await context.request.get(
          `/api/w/${seeded.workspace}/files/${seeded.pictureId}`,
          { maxRedirects: 0 },
        );
        expect(own.status()).toBe(302);
        const hidden = await context.request.get(
          `/api/w/${seeded.workspace}/files/${seeded.privateId}`,
          { maxRedirects: 0 },
        );
        const missing = await context.request.get(
          `/api/w/${seeded.workspace}/files/${crypto.randomUUID()}`,
          { maxRedirects: 0 },
        );
        expect(hidden.status()).toBe(404);
        expect(missing.status()).toBe(404);
        expect(await hidden.text()).toBe(await missing.text());
        expect(hidden.headers().location).toBeUndefined();
      } finally {
        await context.close();
      }
    });

    test('a file that has not arrived yet opens the copy at the source', async ({
      browser,
      baseURL,
    }) => {
      const context = await browser.newContext({ baseURL });
      await openSessionAs(context, baseURL, 'member');
      try {
        const answer = await context.request.get(
          `/api/w/${seeded.workspace}/files/${seeded.pendingId}`,
          { maxRedirects: 0 },
        );
        expect(answer.status()).toBe(302);
        expect(answer.headers().location).toMatch(/^https:\/\/uploads\.linear\.app\//);
        expect(answer.headers()['referrer-policy']).toBe('no-referrer');
      } finally {
        await context.close();
      }
    });

    for (const scheme of ['light', 'dark'] as const) {
      test(`on a phone, in the ${scheme} theme, the picture stays inside the page`, async ({
        browser,
        baseURL,
      }) => {
        const context = await browser.newContext({
          baseURL,
          viewport: { width: 375, height: 800 },
          colorScheme: scheme,
        });
        await openSessionAs(context, baseURL, 'member');
        const page = await context.newPage();
        try {
          await page.goto(harness({ view: 'issue', team: seeded.engTeam, issue: seeded.engIssue }));
          const picture = page.getByRole('img', { name: 'the roadmap' }).first();
          await expect(picture).toBeVisible({ timeout: 15_000 });
          await expect
            .poll(() =>
              picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
            )
            .toBe(640);
          const box = await picture.boundingBox();
          expect(box?.width ?? 0).toBeLessThanOrEqual(375);
          expect(box?.height ?? 0).toBeLessThanOrEqual(480);
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          expect(overflow).toBeLessThanOrEqual(0);
        } finally {
          await context.close();
        }
      });
    }
  });
