// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  candidatesFromDrop,
  candidatesFromFiles,
  planUploads,
  uploadHandoffFile,
} from './uploads.ts';

function fileOf(path: string, content = 'x', size?: number): File {
  const file = new File([content], path.split('/').at(-1) ?? path);
  Object.defineProperty(file, 'webkitRelativePath', { value: path.includes('/') ? path : '' });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

/** The entries a browser hands out for a dropped folder. */
const fileEntry = (path: string, content = 'x') => ({
  isFile: true,
  isDirectory: false,
  name: path.split('/').at(-1),
  fullPath: `/${path}`,
  file: (done: (file: File) => void) => done(new File([content], path.split('/').at(-1) ?? path)),
});
const dirEntry = (path: string, children: unknown[]) => ({
  isFile: false,
  isDirectory: true,
  name: path.split('/').at(-1),
  fullPath: `/${path}`,
  createReader() {
    let given = false;
    return {
      // Real readers answer in batches until an empty one.
      readEntries(done: (entries: unknown[]) => void) {
        done(given ? [] : children);
        given = true;
      },
    };
  },
});
const itemOf = (entry: unknown) => ({ kind: 'file', webkitGetAsEntry: () => entry });

describe('the paths of what is added', () => {
  it('a folder of 3 files keeps its tree', async () => {
    const tree = dirEntry('project', [
      fileEntry('project/readme.md'),
      dirEntry('project/src', [
        fileEntry('project/src/a.ts'),
        dirEntry('project/src/deep', [fileEntry('project/src/deep/b.ts')]),
      ]),
    ]);
    const found = await candidatesFromDrop([itemOf(tree)] as unknown as DataTransferItem[]);
    expect(found.map((candidate) => candidate.path).sort()).toEqual([
      'project/readme.md',
      'project/src/a.ts',
      'project/src/deep/b.ts',
    ]);
  });

  it('a single dropped file keeps just its name', async () => {
    const found = await candidatesFromDrop([
      itemOf(fileEntry('notes.txt')),
    ] as unknown as DataTransferItem[]);
    expect(found.map((candidate) => candidate.path)).toEqual(['notes.txt']);
  });

  it('the folder button gives the relative path of each file, a plain file its name', () => {
    const found = candidatesFromFiles([fileOf('top/inner/a.txt'), fileOf('b.txt')]);
    expect(found.map((candidate) => candidate.path)).toEqual(['top/inner/a.txt', 'b.txt']);
  });
});

describe('what is checked before any request', () => {
  const candidates = (...paths: string[]) => paths.map((path) => ({ path, file: fileOf(path) }));

  it('a path with .. is refused before upload and listed', () => {
    const plan = planUploads(
      candidates('ok/a.txt', '../evil.txt', 'a/../../b.txt', '/abs.txt'),
      [],
    );
    expect(plan.accepted.map((one) => one.path)).toEqual(['ok/a.txt']);
    expect(plan.refused).toEqual([
      { path: '../evil.txt', reason: 'dot_segment' },
      { path: 'a/../../b.txt', reason: 'dot_segment' },
      { path: '/abs.txt', reason: 'absolute' },
    ]);
  });

  it('a duplicate folded path is refused, against the batch and against what is already listed', () => {
    const plan = planUploads(candidates('Docs/A.txt', 'docs/a.txt', 'new.txt'), ['NEW.txt']);
    expect(plan.accepted.map((one) => one.path)).toEqual(['Docs/A.txt']);
    expect(plan.refused).toEqual([
      { path: 'docs/a.txt', reason: 'duplicate' },
      { path: 'new.txt', reason: 'duplicate' },
    ]);
  });

  it('an empty file is refused (the storage keeps no empty object)', () => {
    const plan = planUploads([{ path: 'empty.txt', file: fileOf('empty.txt', '') }], []);
    expect(plan.refused).toEqual([{ path: 'empty.txt', reason: 'empty' }]);
  });

  it('a file over the largest the server can ever take is refused with that number', () => {
    const big = { path: 'big.bin', file: fileOf('big.bin', 'x', 5_368_709_121) };
    const plan = planUploads([big], []);
    expect(plan.refused).toEqual([{ path: 'big.bin', reason: 'too_large', limit: 5_368_709_120 }]);
  });

  it('a file over a limit the server told us about is refused with that number', () => {
    const plan = planUploads([{ path: 'a.bin', file: fileOf('a.bin', 'x', 200) }], [], {
      maxFileBytes: 100,
    });
    expect(plan.refused).toEqual([{ path: 'a.bin', reason: 'too_large', limit: 100 }]);
  });

  it('more than 1000 files is refused for the ones past the limit', () => {
    const many = Array.from({ length: 1002 }, (_, i) => ({
      path: `f/${i}.txt`,
      file: fileOf(`f/${i}.txt`),
    }));
    const plan = planUploads(many, []);
    expect(plan.accepted).toHaveLength(1000);
    expect(plan.refused.map((one) => one.reason)).toEqual(['too_many', 'too_many']);
  });
});

describe('one upload', () => {
  it('init, then the signed form with its fields first and the file last, then complete', async () => {
    const calls: string[] = [];
    const api = vi.fn(async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${path} ${init?.body ?? ''}`);
      if (path.endsWith('/handoff-files')) {
        return {
          file: { id: 'f1', path: 'a/b.txt', size: 3, contentType: 'application/octet-stream' },
          upload: {
            url: 'https://storage.example/up',
            method: 'POST',
            fields: { key: 'k', policy: 'p' },
          },
        };
      }
      return { file: { id: 'f1' } };
    });
    let form: FormData | null = null;
    const request = {
      upload: {} as XMLHttpRequestUpload,
      open: vi.fn(),
      send: vi.fn((body: FormData) => {
        form = body;
        queueMicrotask(() => {
          (request as unknown as { status: number }).status = 204;
          (request as unknown as { onload: () => void }).onload();
        });
      }),
      withCredentials: true,
      status: 0,
    } as unknown as XMLHttpRequest;
    const progress = vi.fn();
    const controller = new AbortController();
    const done = await uploadHandoffFile(
      'w',
      { path: 'a/b.txt', file: fileOf('a/b.txt', 'abc') },
      progress,
      controller.signal,
      { api: api as never, createRequest: () => request },
    );
    expect(done).toEqual({ id: 'f1' });
    expect(calls).toEqual([
      'POST /api/w/w/handoff-files {"path":"a/b.txt","size":3}',
      'POST /api/w/w/handoff-files/f1/complete ',
    ]);
    expect([...(form as unknown as FormData).keys()]).toEqual(['key', 'policy', 'file']);
    expect(request.withCredentials).toBe(false);
    expect(progress).toHaveBeenLastCalledWith(1);
  });
});
