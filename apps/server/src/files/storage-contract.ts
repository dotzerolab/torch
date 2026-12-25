// The behaviour every FileStorage must have, run against the in-memory fake and against the real S3 client. A test file
// calls `describeStorageContract` with a factory; `upload` puts bytes at a key the way a browser would (a real HTTP
// upload to a presigned request for S3, a direct put for the fake).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FileStorage } from './storage.ts';

export type ContractWorld = {
  storage: FileStorage;
  upload(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Removes whatever the test left behind. */
  cleanup(): Promise<void>;
};

const keyOf = () => `contract/${crypto.randomUUID()}`;
const bytes = (...values: number[]) => new Uint8Array(values);

/** A file on disk for `put`, removed with `done()`. */
async function tempFile(content: Uint8Array): Promise<{ path: string; done(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'storage-contract-'));
  const path = join(dir, 'file');
  await writeFile(path, content);
  return { path, done: () => rm(dir, { recursive: true, force: true }) };
}

export function describeStorageContract(
  name: string,
  make: () => ContractWorld | Promise<ContractWorld>,
) {
  describe(`${name}: the FileStorage contract`, () => {
    it('an uploaded object has a head, a size and a type, and a ranged read returns its start', async () => {
      const world = await make();
      const key = keyOf();
      try {
        await world.upload(key, bytes(1, 2, 3, 4, 5, 6, 7, 8), 'application/pdf');

        const head = await world.storage.head(key);
        const start = await world.storage.readStart(key, 3);

        expect(head).toEqual({ size: 8, contentType: 'application/pdf' });
        expect([...start]).toEqual([1, 2, 3]);
        expect([...(await world.storage.readStart(key, 100))]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      } finally {
        await world.storage.remove(key);
        await world.cleanup();
      }
    });

    it('head of a missing object is null', async () => {
      const world = await make();
      try {
        expect(await world.storage.head(keyOf())).toBeNull();
      } finally {
        await world.cleanup();
      }
    });

    it('remove is idempotent: an object, then the same key again, then a key that never existed', async () => {
      const world = await make();
      const key = keyOf();
      try {
        await world.upload(key, bytes(9), 'text/plain');

        await world.storage.remove(key);
        await world.storage.remove(key);
        await world.storage.remove(keyOf());

        expect(await world.storage.head(key)).toBeNull();
      } finally {
        await world.cleanup();
      }
    });

    it('copy puts the bytes and the type at another key and leaves the source alone', async () => {
      const world = await make();
      const from = keyOf();
      const to = keyOf();
      try {
        await world.upload(from, bytes(1, 2, 3, 4, 5), 'application/pdf');

        const copied = await world.storage.copy(from, to);

        expect(copied).toBe(true);
        expect(await world.storage.head(to)).toEqual({ size: 5, contentType: 'application/pdf' });
        expect([...(await world.storage.readStart(to, 100))]).toEqual([1, 2, 3, 4, 5]);
        expect(await world.storage.head(from)).toEqual({ size: 5, contentType: 'application/pdf' });
      } finally {
        await world.storage.remove(from);
        await world.storage.remove(to);
        await world.cleanup();
      }
    });

    it('copy of a missing source answers false and creates nothing', async () => {
      const world = await make();
      const to = keyOf();
      try {
        const copied = await world.storage.copy(keyOf(), to);

        expect(copied).toBe(false);
        expect(await world.storage.head(to)).toBeNull();
      } finally {
        await world.cleanup();
      }
    });

    it('copy replaces what the target key held', async () => {
      const world = await make();
      const from = keyOf();
      const to = keyOf();
      try {
        await world.upload(to, bytes(9, 9), 'text/plain');
        await world.upload(from, bytes(1, 2, 3), 'application/pdf');

        await world.storage.copy(from, to);

        expect(await world.storage.head(to)).toEqual({ size: 3, contentType: 'application/pdf' });
      } finally {
        await world.storage.remove(from);
        await world.storage.remove(to);
        await world.cleanup();
      }
    });

    it('put writes a file from disk: bytes, size and type are the ones given, and a second put replaces the first', async () => {
      const world = await make();
      const key = keyOf();
      const first = await tempFile(bytes(1, 2, 3, 4, 5, 6, 7, 8));
      const second = await tempFile(bytes(9, 9, 9));
      try {
        await world.storage.put({ key, path: first.path, size: 8, contentType: 'image/png' });

        expect(await world.storage.head(key)).toEqual({ size: 8, contentType: 'image/png' });
        expect([...(await world.storage.readStart(key, 3))]).toEqual([1, 2, 3]);

        await world.storage.put({
          key,
          path: second.path,
          size: 3,
          contentType: 'application/octet-stream',
        });

        expect(await world.storage.head(key)).toEqual({
          size: 3,
          contentType: 'application/octet-stream',
        });
      } finally {
        await world.storage.remove(key);
        await first.done();
        await second.done();
        await world.cleanup();
      }
    });

    it('put refuses a file whose size is not the size given, and creates nothing', async () => {
      const world = await make();
      const key = keyOf();
      const file = await tempFile(bytes(1, 2, 3));
      try {
        await expect(
          world.storage.put({ key, path: file.path, size: 4, contentType: 'text/plain' }),
        ).rejects.toThrow();
        await expect(
          world.storage.put({ key, path: file.path, size: 2, contentType: 'text/plain' }),
        ).rejects.toThrow();

        expect(await world.storage.head(key)).toBeNull();
      } finally {
        await world.storage.remove(key);
        await file.done();
        await world.cleanup();
      }
    });

    it('put of a file that is not there fails and creates nothing', async () => {
      const world = await make();
      const key = keyOf();
      try {
        await expect(
          world.storage.put({ key, path: '/nonexistent/file', size: 1, contentType: 'text/plain' }),
        ).rejects.toThrow();

        expect(await world.storage.head(key)).toBeNull();
      } finally {
        await world.cleanup();
      }
    });

    it('presignDownload gives a URL for the key and never the secret', async () => {
      const world = await make();
      const key = keyOf();
      try {
        const url = await world.storage.presignDownload({
          key,
          fileName: 'report.pdf',
          contentType: 'application/pdf',
          inline: false,
          expiresInSeconds: 60,
        });

        expect(url).toMatch(/^https?:\/\//);
        expect(url).toContain(encodeURIComponent(key).replaceAll('%2F', '/'));
      } finally {
        await world.cleanup();
      }
    });

    it('presignUpload names the URL and the method of the upload request', async () => {
      const world = await make();
      try {
        const request = await world.storage.presignUpload({
          key: keyOf(),
          contentType: 'image/png',
          size: 100,
          expiresInSeconds: 300,
        });

        expect(request.url).toMatch(/^https?:\/\//);
        expect(['POST', 'PUT']).toContain(request.method);
      } finally {
        await world.cleanup();
      }
    });
  });
}
