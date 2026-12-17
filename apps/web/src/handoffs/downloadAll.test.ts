// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readZip } from '../test/zip.ts';
import { downloadAll, MAX_BLOB_BYTES, perFileLinks } from './downloadAll.ts';

const SECRET = 'https://storage.example/bucket/key-abc?X-Amz-Signature=deadbeef';
const url = (n: number) => `${SECRET}&n=${n}`;
const bytes = (text: string) => new TextEncoder().encode(text);
const file = (path: string, content: string, n = 0) => ({
  path,
  size: content.length,
  url: url(n),
});

/** A fetch that answers each url from a table: a body, or a failure. */
function fetcher(table: Record<string, string | 'fail' | 404>) {
  return vi.fn(async (target: string) => {
    const answer = table[target];
    if (answer === 'fail') throw new TypeError(`failed to fetch ${target}`);
    if (answer === 404) return new Response('nope', { status: 404 });
    if (answer === undefined) throw new Error('unknown url');
    return new Response(bytes(answer), { status: 200 });
  });
}

type Saved = { name: string; blob: Blob };
function sinks() {
  const saved: Saved[] = [];
  return { saved, saveBlob: (name: string, blob: Blob) => saved.push({ name, blob }) };
}
const zipOf = async (saved: Saved[]) =>
  readZip(new Uint8Array(await (saved[0] as Saved).blob.arrayBuffer()));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('download all', () => {
  it('the zip has every path with the tree preserved and the right bytes', async () => {
    const files = [
      file('readme.md', 'hello', 1),
      file('src/a.ts', 'const a = 1;', 2),
      file('src/deep/er/b.ts', 'const b = 2;', 3),
    ];
    const get = fetcher({ [url(1)]: 'hello', [url(2)]: 'const a = 1;', [url(3)]: 'const b = 2;' });
    const out = sinks();
    const result = await downloadAll(
      { files },
      { fetch: get, sink: null, saveBlob: out.saveBlob, name: 'handoff-7.zip' },
    );
    expect(result).toEqual({ ok: true });
    expect(out.saved[0]?.name).toBe('handoff-7.zip');
    const entries = await zipOf(out.saved);
    expect(entries.map((e) => e.name).sort()).toEqual([
      'readme.md',
      'src/a.ts',
      'src/deep/er/b.ts',
    ]);
    const text = Object.fromEntries(
      entries.map((e) => [e.name, new TextDecoder().decode(e.bytes)]),
    );
    expect(text).toEqual({
      'readme.md': 'hello',
      'src/a.ts': 'const a = 1;',
      'src/deep/er/b.ts': 'const b = 2;',
    });
  });

  it('a manifest path of ../x or an absolute path is skipped and reported, never zipped nor fetched', async () => {
    const files = [
      file('ok.txt', 'fine', 1),
      file('../x', 'bad', 2),
      file('/etc/passwd', 'bad', 3),
      file('a/../../up.txt', 'bad', 4),
      file('C:\\win.txt', 'bad', 5),
      file('a\\b.txt', 'bad', 6),
    ];
    const get = fetcher({ [url(1)]: 'fine' });
    const out = sinks();
    const result = await downloadAll(
      { files },
      { fetch: get, sink: null, saveBlob: out.saveBlob, name: 'z.zip' },
    );
    expect(result).toEqual({
      ok: false,
      failed: ['../x', '/etc/passwd', 'a/../../up.txt', 'C:\\win.txt', 'a\\b.txt'],
    });
    expect((await zipOf(out.saved)).map((e) => e.name)).toEqual(['ok.txt']);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(url(1));
  });

  it('a duplicate folded path is renamed with a numeric suffix, never overwritten', async () => {
    const files = [
      file('Docs/Notes.txt', 'one', 1),
      file('docs/notes.txt', 'two', 2),
      file('DOCS/NOTES.txt', 'three', 3),
      file('docs/notes (2).txt', 'four', 4),
    ];
    const get = fetcher({ [url(1)]: 'one', [url(2)]: 'two', [url(3)]: 'three', [url(4)]: 'four' });
    const out = sinks();
    const result = await downloadAll(
      { files },
      { fetch: get, sink: null, saveBlob: out.saveBlob, name: 'z.zip' },
    );
    expect(result).toEqual({ ok: true });
    const entries = await zipOf(out.saved);
    const byName = Object.fromEntries(
      entries.map((e) => [e.name, new TextDecoder().decode(e.bytes)]),
    );
    expect(Object.keys(byName)).toHaveLength(4);
    expect(byName['Docs/Notes.txt']).toBe('one');
    // A name another file already has is not taken: the renamed ones skip it.
    expect(byName['docs/notes (2).txt']).toBe('four');
    expect(byName['docs/notes (3).txt']).toBe('two');
    expect(byName['DOCS/NOTES (4).txt']).toBe('three');
    expect(Object.values(byName).sort()).toEqual(['four', 'one', 'three', 'two']);
    const folded = entries.map((e) => e.name.toLowerCase());
    expect(new Set(folded).size).toBe(4);
  });

  it('a failing URL is reported and the rest are zipped', async () => {
    const files = [
      file('a.txt', 'aaa', 1),
      file('b.txt', 'bbb', 2),
      file('c.txt', 'ccc', 3),
      file('d.txt', 'ddd', 4),
    ];
    const get = fetcher({ [url(1)]: 'aaa', [url(2)]: 'fail', [url(3)]: 404, [url(4)]: 'ddd' });
    const out = sinks();
    const result = await downloadAll(
      { files },
      { fetch: get, sink: null, saveBlob: out.saveBlob, name: 'z.zip' },
    );
    expect(result).toEqual({ ok: false, failed: ['b.txt', 'c.txt'] });
    expect((await zipOf(out.saved)).map((e) => e.name)).toEqual(['a.txt', 'd.txt']);
  });

  it('when every file fails nothing is saved', async () => {
    const out = sinks();
    const result = await downloadAll(
      { files: [file('a.txt', 'a', 1)] },
      { fetch: fetcher({ [url(1)]: 'fail' }), sink: null, saveBlob: out.saveBlob, name: 'z.zip' },
    );
    expect(result).toEqual({ ok: false, failed: ['a.txt'] });
    expect(out.saved).toHaveLength(0);
  });

  it('over 500 MB without the File System Access API falls back to per-file links', async () => {
    const big = { path: 'big/one.bin', size: MAX_BLOB_BYTES, url: url(1) };
    const more = { path: 'big/two.bin', size: 1, url: url(2) };
    const get = vi.fn();
    const out = sinks();
    const result = await downloadAll(
      { files: [big, more, { path: '../evil', size: 1, url: url(3) }] },
      { fetch: get, sink: null, saveBlob: out.saveBlob, name: 'z.zip' },
    );
    expect(result).toEqual({ ok: false, failed: ['../evil'], tooLarge: true });
    expect(get).not.toHaveBeenCalled();
    expect(out.saved).toHaveLength(0);
    // The links are only the safe paths, for the screen to show; nothing else keeps a URL.
    expect(perFileLinks({ files: [big, more, { path: '../evil', size: 1, url: url(3) }] })).toEqual(
      [
        { path: 'big/one.bin', url: url(1) },
        { path: 'big/two.bin', url: url(2) },
      ],
    );
  });

  it('exactly 500 MB still goes in a blob', async () => {
    const out = sinks();
    const result = await downloadAll(
      { files: [{ path: 'big.bin', size: MAX_BLOB_BYTES, url: url(1) }] },
      {
        fetch: fetcher({ [url(1)]: 'tiny body' }),
        sink: null,
        saveBlob: out.saveBlob,
        name: 'z.zip',
      },
    );
    expect(result).toEqual({ ok: true });
    expect(out.saved).toHaveLength(1);
  });

  it('over 500 MB with a file sink streams into the sink', async () => {
    let written = 0;
    const sink = new WritableStream<Uint8Array>({
      write(chunk) {
        written += chunk.byteLength;
      },
    });
    const files = [{ path: 'big.bin', size: MAX_BLOB_BYTES + 1, url: url(1) }];
    const out = sinks();
    const result = await downloadAll(
      { files },
      { fetch: fetcher({ [url(1)]: 'tiny body' }), sink, saveBlob: out.saveBlob, name: 'z.zip' },
    );
    expect(result).toEqual({ ok: true });
    expect(written).toBeGreaterThan(0);
    expect(out.saved).toHaveLength(0);
  });

  it('the manifest URLs are never logged or stored', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    // The module has no business with storage: any call would show here.
    const storage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn(), length: 0 };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    const files = [file('a.txt', 'a', 1), file('b.txt', 'b', 2), file('../c', 'c', 3)];
    const get = fetcher({ [url(1)]: 'a', [url(2)]: 'fail' });
    const out = sinks();
    const result = await downloadAll(
      { files },
      { fetch: get, sink: null, saveBlob: out.saveBlob, name: 'z.zip' },
    );
    const seen = [
      ...spies.flatMap((spy) => spy.mock.calls.flat()),
      ...storage.setItem.mock.calls.flat(),
      JSON.stringify(result),
    ].map(String);
    expect(seen.some((line) => line.includes('storage.example') || line.includes('deadbeef'))).toBe(
      false,
    );
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
