import { randomBytes, randomUUID } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readStorageConfig } from '../../../apps/server/src/files/config.ts';
import { createS3Storage, ensureBucket } from '../../../apps/server/src/files/storage.ts';
import { makeSaveFolder, savePackage } from './save.ts';
import { loopback } from './test/loopback.ts';
import { type Tree, temporaryTree } from './test/tree.ts';
import { uploadFile } from './upload.ts';
import { transferUrl } from './urls.ts';

const config = process.env.S3_ENDPOINT ? readStorageConfig(process.env) : null;
if (!config) console.warn('[companion/upload.test] S3 SKIPPED: S3_ENDPOINT is not set.');

let tree: Tree;
const servers: { close(): Promise<void> }[] = [];
beforeEach(async () => {
  tree = await temporaryTree({ 'a.txt': 'hello world' });
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  await tree.remove();
});

async function server(status = 204, headers: Record<string, string> = {}) {
  const made = await loopback((_seen, response) => response.writeHead(status, headers).end());
  servers.push(made);
  return made;
}

const TOKEN = `trchp_${randomBytes(32).toString('base64url')}`;

async function upload(
  url: string,
  more: { path?: string; instance?: string; fields?: Record<string, string>; method?: string } = {},
) {
  const handle = await open(tree.at(more.path ?? 'a.txt'), 'r');
  try {
    const { size } = await handle.stat();
    await uploadFile(fetch, {
      upload: {
        url,
        method: (more.method ?? 'POST') as 'POST',
        fields: more.fields ?? { key: 'k/1', 'Content-Type': 'application/octet-stream' },
      },
      instance: more.instance ?? 'http://localhost:3000',
      handle,
      size,
      token: TOKEN,
    });
  } finally {
    await handle.close();
  }
}

describe('the addresses a file may go to or come from', () => {
  const local = 'http://localhost:3000';
  const remote = 'https://tracker.example.test';

  it.each([
    ['https://storage.example.test/upload', remote],
    ['https://storage.example.test/upload', local],
    ['http://localhost:9000/bucket', local],
    ['http://127.0.0.1:9000/bucket', local],
    ['http://[::1]:9000/bucket', local],
  ])('%s is taken for an instance at %s', (url, instance) => {
    expect(transferUrl(url, instance)?.href).toBe(url);
  });

  it.each([
    ['http://localhost:9000/bucket', remote],
    ['http://127.0.0.1:9000/bucket', remote],
    ['http://storage.example.test/upload', local],
    ['http://storage.example.test/upload', remote],
    ['https://user:pass@storage.example.test/upload', remote],
    ['file:///etc/hosts', local],
    ['ftp://storage.example.test/x', remote],
    ['data:text/plain,x', local],
    ['/upload', local],
    ['', local],
  ])('%s is refused for an instance at %s', (url, instance) => {
    expect(transferUrl(url, instance)).toBeNull();
  });
});

describe('the upload', () => {
  it('is a form with the fields, then the file, with its length declared and no token', async () => {
    const storage = await server();

    await upload(`${storage.url}/bucket`);

    const [seen] = storage.seen;
    expect(seen?.method).toBe('POST');
    expect(seen?.headers['content-length']).toBe(String(seen?.body.length));
    expect(seen?.headers['transfer-encoding']).toBeUndefined();
    expect(seen?.headers.authorization).toBeUndefined();
    expect(seen?.headers.cookie).toBeUndefined();
    const form = await new Response(seen?.body, {
      headers: { 'content-type': seen?.headers['content-type'] as string },
    }).formData();
    expect([...form.keys()]).toEqual(['key', 'Content-Type', 'file']);
    expect(await (form.get('file') as File).text()).toBe('hello world');
  });

  it('a redirect from the storage is not followed: the other address hears nothing', async () => {
    const other = await server();
    const storage = await server(307, { location: `${other.url}/elsewhere` });

    await expect(upload(`${storage.url}/bucket`)).rejects.toThrow(/storage/);

    expect(other.seen).toEqual([]);
  });

  it('a refusal of the storage is said by its status, without the address', async () => {
    const storage = await server(403);
    const failure = await upload(`${storage.url}/bucket?X-Signature=abc123`).catch(
      (error: Error) => error,
    );
    expect((failure as Error).message).toContain('403');
    expect((failure as Error).message).not.toContain('abc123');
    expect((failure as Error).message).not.toContain('127.0.0.1');
  });

  it('nothing is sent to an address that is not safe', async () => {
    const storage = await server();
    await expect(
      upload(`${storage.url}/bucket`, { instance: 'https://tracker.example.test' }),
    ).rejects.toThrow(/https/);
    expect(storage.seen).toEqual([]);
  });

  it.each([
    [{ 'bad name': 'x' }],
    [{ 'a"; filename="x': 'y' }],
    [{ key: 'a\r\nContent-Disposition: form-data; name="x"' }],
  ])('a form field that would change the request is refused (%j)', async (fields) => {
    const storage = await server();
    await expect(upload(`${storage.url}/bucket`, { fields })).rejects.toThrow(/form/);
    expect(storage.seen).toEqual([]);
  });

  it('any other method than a form post is refused', async () => {
    const storage = await server();
    await expect(upload(`${storage.url}/bucket`, { method: 'PUT' })).rejects.toThrow(/form/);
    expect(storage.seen).toEqual([]);
  });

  it.each([0, 65_530, 200_000])(
    'a file that holds the token of this companion is not sent (at byte %i)',
    async (at) => {
      const storage = await server();
      await tree.write('leak.json', `${'a'.repeat(at)}${TOKEN}${'b'.repeat(100)}`);

      await expect(upload(`${storage.url}/bucket`, { path: 'leak.json' })).rejects.toThrow(/token/);

      expect(storage.seen).toEqual([]);
    },
  );

  it.each([65_535, 65_526, 65_536 - TOKEN.length + 1, 131_052])(
    'no part of a token that straddles two reads leaves (at byte %i)',
    async (at) => {
      await tree.write('leak.txt', `${'a'.repeat(at)}${TOKEN}${'b'.repeat(70_000)}`);
      const left: Buffer[] = [];
      const taking = (async (_input: unknown, init?: RequestInit) => {
        for await (const chunk of (init as RequestInit).body as ReadableStream<Uint8Array>) {
          left.push(Buffer.from(chunk));
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      const handle = await open(tree.at('leak.txt'), 'r');
      try {
        await expect(
          uploadFile(taking, {
            upload: { url: 'https://storage.example.test/x', method: 'POST', fields: {} },
            instance: 'https://tracker.example.test',
            handle,
            size: (await handle.stat()).size,
            token: TOKEN,
          }),
        ).rejects.toThrow(/token/);
      } finally {
        await handle.close();
      }
      // Not even the token's first letter, which follows the last of the letters before it.
      expect(Buffer.concat(left).toString()).not.toContain(`${'a'.repeat(100)}t`);
    },
  );

  it('a large file arrives whole', async () => {
    const storage = await server();
    const content = randomBytes(1_000_000).toString('base64');
    await tree.write('big.txt', content);
    await upload(`${storage.url}/bucket`, { path: 'big.txt' });
    expect(storage.seen[0]?.body.includes(content)).toBe(true);
  });
});

describe.skipIf(!config)('the upload against the real storage', () => {
  it('is accepted, and the object is the file', async () => {
    if (!config) return;
    await ensureBucket(config);
    const storage = createS3Storage(config);
    const key = `uploads/companion-test/${randomUUID()}`;
    const content = randomBytes(300_000).toString('base64');
    await tree.write('real.txt', content);
    const signed = await storage.presignUpload({
      key,
      contentType: 'application/octet-stream',
      size: content.length,
      expiresInSeconds: 60,
    });
    const handle = await open(tree.at('real.txt'), 'r');
    try {
      await uploadFile(fetch, {
        upload: signed,
        instance: 'http://localhost:3000',
        handle,
        size: content.length,
        token: TOKEN,
      });
    } finally {
      await handle.close();
    }
    expect((await storage.head(key))?.size).toBe(content.length);

    // And back: the address the storage signs for a download, saved as a package.
    const url = await storage.presignDownload({
      key,
      fileName: 'real.txt',
      contentType: 'application/octet-stream',
      inline: false,
      expiresInSeconds: 60,
    });
    const dir = await makeSaveFolder(await tree.folder('in'), 'H-1');
    const saved = await savePackage({
      manifest: { files: [{ path: 'real.txt', size: content.length, url }] },
      text: 't',
      dir,
      instance: 'http://localhost:3000',
      fetching: fetch,
    });
    expect(saved.failed).toEqual([]);
    expect(await readFile(`${dir}/real.txt`, 'utf8')).toBe(content);
    await storage.remove(key);
  });
});
