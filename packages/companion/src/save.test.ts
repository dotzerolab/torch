import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, symlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalRefusal } from './local-files.ts';
import { type Manifest, makeSaveFolder, savePackage, saveTarget } from './save.ts';
import { type Tree, temporaryTree } from './test/tree.ts';

const INSTANCE = 'https://tracker.example.test';
const STORE = 'https://storage.example.test';

let tree: Tree;
let saveDir: string;
let asked: { url: string; redirect: RequestInit['redirect']; headers: Headers }[];

beforeEach(async () => {
  tree = await temporaryTree({ 'outside/kept.txt': 'kept' });
  saveDir = await tree.folder('in');
  asked = [];
});
afterEach(async () => {
  await tree.remove();
});

const config = (dir: string | null = saveDir, asGiven = dir) => ({
  serverUrl: INSTANCE,
  saveDir: dir,
  saveDirAsGiven: asGiven,
});

/** A storage that answers `contents[n]` for file n, and a manifest with the sizes declared. */
function pack(entries: [path: string, content: string, declared?: number][]) {
  const manifest: Manifest = {
    files: entries.map(([path, content, declared], n) => ({
      path,
      size: declared ?? Buffer.byteLength(content),
      url: `${STORE}/${n}?signature=secret-${n}`,
    })),
  };
  const fetching = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    asked.push({ url: url.href, redirect: init?.redirect, headers: new Headers(init?.headers) });
    return new Response(entries[Number(url.pathname.slice(1))]?.[1] ?? '');
  }) as typeof fetch;
  return { manifest, fetching };
}

async function save(
  entries: Parameters<typeof pack>[0],
  more: { dir?: string; text?: string; platform?: NodeJS.Platform } = {},
) {
  const { manifest, fetching } = pack(entries);
  const dir = more.dir ?? (await makeSaveFolder(saveDir, 'H-1'));
  const result = await savePackage({
    manifest,
    text: more.text ?? 'The handoff text',
    dir,
    instance: INSTANCE,
    fetching,
    platform: more.platform,
  });
  return { ...result, dir };
}

/** Every file under a folder, with its content. */
async function tree_(dir: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found[relative(dir, path)] = await readFile(path, 'utf8');
  }
  return found;
}

describe('the folder of a save', () => {
  const target = (saveTo: string, cfg = config()) => saveTarget(cfg, saveTo, 'H-12');

  it('is a folder named after the handoff when nothing is asked', () => {
    expect(target('')).toBe('H-12');
    expect(target('.')).toBe('H-12');
  });

  it('is what was asked, relative to the save folder or absolute inside it', () => {
    expect(target('a/b')).toBe(join('a', 'b'));
    expect(target(join(saveDir, 'a'))).toBe('a');
  });

  it('takes an absolute path through the name the save folder was given by', () => {
    const cfg = config(saveDir, tree.at('alias'));
    expect(target(tree.at('alias/a'), cfg)).toBe('a');
  });

  it.each(['..', '../x', 'a/../..', '/etc', '/', 'a/../../in-two'])(
    'refuses %j: outside the save folder',
    (saveTo) => {
      expect(() => target(saveTo)).toThrow(LocalRefusal);
    },
  );

  it('refuses the save folder itself, asked by its full path', () => {
    expect(() => target(saveDir)).toThrow(LocalRefusal);
  });

  it.each(['.git', '.git/hooks', 'a/.GIT/x', '.claude', '.vscode', '.ssh', 'a/.config/b', '.h'])(
    'refuses %j: a hidden folder',
    (saveTo) => {
      expect(() => target(saveTo)).toThrow(/hidden/);
    },
  );

  it.each(['~', '~/Downloads/x', 'a/~', '~other/x'])(
    'refuses %j: a folder of that name would read as a home folder',
    (saveTo) => {
      expect(() => target(saveTo)).toThrow(/~/);
    },
  );

  it.each(['node_modules', 'node_modules/x', 'a/Node_Modules/b', 'a/node_modules'])(
    'refuses %j: the project may load what is there',
    (saveTo) => {
      expect(() => target(saveTo)).toThrow(/node_modules/);
    },
  );

  it('says how to set a save folder when there is none', () => {
    expect(() => target('x', config(null))).toThrow(/--save-dir/);
  });

  it('refuses a handoff name that is not a plain name', () => {
    for (const ref of ['../x', '.x', 'a/b', '']) {
      expect(() => saveTarget(config(), '', ref)).toThrow(LocalRefusal);
    }
  });

  it('is created, parents included', async () => {
    const dir = await makeSaveFolder(saveDir, join('a', 'b'));
    expect(dir).toBe(join(saveDir, 'a', 'b'));
    expect((await stat(dir)).isDirectory()).toBe(true);
  });

  it('may exist when it is empty', async () => {
    await mkdir(join(saveDir, 'empty'));
    expect(await makeSaveFolder(saveDir, 'empty')).toBe(join(saveDir, 'empty'));
  });

  it('refuses one that holds anything', async () => {
    await tree.write('in/full/.keep', '');
    await expect(makeSaveFolder(saveDir, 'full')).rejects.toThrow(/not empty/);
  });

  it('refuses a parent that is a link out of the save folder, and writes nothing there', async () => {
    await symlink(tree.at('outside'), join(saveDir, 'away'));
    await expect(makeSaveFolder(saveDir, join('away', 'new'))).rejects.toThrow(LocalRefusal);
    await expect(makeSaveFolder(saveDir, 'away')).rejects.toThrow(LocalRefusal);
    expect(await readdir(tree.at('outside'))).toEqual(['kept.txt']);
  });

  it('refuses a file where a folder is needed', async () => {
    await tree.write('in/file', 'x');
    await expect(makeSaveFolder(saveDir, join('file', 'x'))).rejects.toThrow(LocalRefusal);
  });
});

describe('saving a package', () => {
  it('writes the text first and the files with their tree', async () => {
    const result = await save([
      ['a.txt', 'one'],
      ['src/deep/b.ts', 'two'],
    ]);
    expect(await tree_(result.dir)).toEqual({
      'handoff.md': 'The handoff text\n',
      'a.txt': 'one',
      [join('src', 'deep', 'b.ts')]: 'two',
    });
    expect(result.saved).toEqual(['handoff.md', 'a.txt', 'src/deep/b.ts']);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.renamed).toEqual([]);
  });

  it('asks for each file with no token and follows no redirect', async () => {
    await save([['a.txt', 'one']]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.redirect).toBe('error');
    expect(asked[0]?.headers.get('authorization')).toBeNull();
  });

  it('makes no file executable', async () => {
    const result = await save([['run.sh', '#!/bin/sh']]);
    for (const name of ['run.sh', 'handoff.md']) {
      expect((await stat(join(result.dir, name))).mode & 0o111).toBe(0);
    }
  });

  it('skips and reports a path with ../, an absolute path and a drive prefix', async () => {
    const result = await save([
      ['../escape.txt', 'x'],
      ['a/../../escape.txt', 'x'],
      ['/tmp/escape.txt', 'x'],
      ['C:\\escape.txt', 'x'],
      ['ok.txt', 'y'],
    ]);
    expect(Object.keys(await tree_(result.dir)).sort()).toEqual(['handoff.md', 'ok.txt']);
    expect(result.skipped.map((one) => one.path)).toEqual([
      '../escape.txt',
      'a/../../escape.txt',
      '/tmp/escape.txt',
      'C:\\escape.txt',
    ]);
    expect(await readdir(saveDir)).toEqual(['H-1']);
    expect(asked).toHaveLength(1);
  });

  it.each([
    '.git',
    '.git/config',
    '.git/hooks/pre-commit',
    'sub/.GIT/hooks/x',
    'sub/.Git',
    '.git./config',
    '.g\u0131t-not/x/.git/y',
  ])('skips %s: a .git folder', async (path) => {
    const result = await save([[path, 'x']]);
    expect(Object.keys(await tree_(result.dir))).toEqual(['handoff.md']);
    expect(result.skipped).toEqual([{ path, reason: expect.stringContaining('.git') }]);
    expect(asked).toEqual([]);
  });

  it.each(['~', '~/x.txt', 'a/~/x'])(
    'skips %s: a name a shell reads as the home folder',
    async (path) => {
      const result = await save([[path, 'x']]);
      expect(Object.keys(await tree_(result.dir))).toEqual(['handoff.md']);
      expect(result.skipped).toEqual([{ path, reason: expect.stringContaining('~') }]);
    },
  );

  it('keeps an editor file whose name only starts like that', async () => {
    const result = await save([['~$notes.docx', 'x']]);
    expect(result.skipped).toEqual([]);
  });

  it('keeps hidden files, and names that only look like the skipped ones', async () => {
    const result = await save([
      ['.gitignore', 'a'],
      ['.editorconfig', 'b'],
      ['git/c', 'c'],
      ['src/mcp.json', 'd'],
      ['node_modules.md', 'e'],
      ['src/.env.example', 'f'],
    ]);
    expect(result.skipped).toEqual([]);
  });

  it.each([
    '.vscode/tasks.json',
    '.claude/settings.json',
    '.github/workflows/x.yml',
    'src/.husky/pre-commit',
    'a/b/.config/x',
    '.envrc',
    'sub/.ENVRC',
    '.mcp.json',
    'sub/.Mcp.Json',
  ])('skips %s: a tool may read or run it, and says where to get it', async (path) => {
    const result = await save([[path, 'x']]);
    expect(Object.keys(await tree_(result.dir))).toEqual(['handoff.md']);
    expect(result.skipped).toEqual([{ path, reason: expect.stringContaining("handoff's page") }]);
    expect(asked).toEqual([]);
  });

  it.each(['node_modules/x/index.js', 'a/Node_Modules/b.js', 'node_modules'])(
    'skips %s: the project may load it',
    async (path) => {
      const result = await save([[path, 'x']]);
      expect(Object.keys(await tree_(result.dir))).toEqual(['handoff.md']);
      expect(result.skipped).toEqual([{ path, reason: expect.stringContaining('node_modules') }]);
      expect(asked).toEqual([]);
    },
  );

  it('a handoff.md in the package never replaces the one written here', async () => {
    const result = await save([
      ['handoff.md', 'theirs'],
      ['HANDOFF.MD', 'theirs too'],
    ]);
    const files = await tree_(result.dir);
    expect(files['handoff.md']).toBe('The handoff text\n');
    expect(Object.values(files).sort()).toEqual(['The handoff text\n', 'theirs', 'theirs too']);
    expect(result.renamed).toEqual([
      { path: 'handoff.md', as: 'handoff (2).md' },
      { path: 'HANDOFF.MD', as: 'HANDOFF (3).MD' },
    ]);
  });

  it('a folder called handoff.md does not replace it either', async () => {
    const result = await save([['handoff.md/x', 'theirs']]);
    expect((await tree_(result.dir))['handoff.md']).toBe('The handoff text\n');
    expect(result.failed).toEqual([{ path: 'handoff.md/x', reason: expect.any(String) }]);
  });

  it('two names that differ only by case both arrive, one numbered', async () => {
    const result = await save([
      ['a/Notes.txt', 'first'],
      ['a/notes.txt', 'second'],
    ]);
    expect(Object.values(await tree_(result.dir)).sort()).toEqual([
      'The handoff text\n',
      'first',
      'second',
    ]);
  });

  it('two names the disk reads as one lose neither', async () => {
    // A disk that ignores case also reads ß as ss: the planner does not, the save must not overwrite.
    const result = await save([
      ['Stra\u00dfe.txt', 'first'],
      ['STRASSE.TXT', 'second'],
    ]);
    expect(Object.values(await tree_(result.dir)).sort()).toEqual([
      'The handoff text\n',
      'first',
      'second',
    ]);
  });

  it('a file and a folder of one name: the second is reported, the first kept', async () => {
    const result = await save([
      ['a', 'file'],
      ['a/b', 'inside'],
    ]);
    expect((await tree_(result.dir)).a).toBe('file');
    expect(result.failed.map((one) => one.path)).toEqual(['a/b']);
  });

  it('refuses a folder that is being saved into already, and writes nothing', async () => {
    const dir = await makeSaveFolder(saveDir, 'H-1');
    await tree.write('in/H-1/handoff.md', 'someone else');
    await expect(save([['a', 'x']], { dir })).rejects.toThrow(/not empty/);
    expect(await tree_(dir)).toEqual({ 'handoff.md': 'someone else' });
  });

  it('a download longer than declared leaves no file behind', async () => {
    const result = await save([['a.txt', 'far too long', 3]]);
    expect(await readdir(result.dir)).toEqual(['handoff.md']);
    expect(result.failed).toEqual([{ path: 'a.txt', reason: expect.stringContaining('size') }]);
  });

  it('stops reading at the declared size', async () => {
    let pulled = 0;
    const endless = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += 1;
            if (pulled > 1000) controller.error(new Error('read on and on'));
            else controller.enqueue(new Uint8Array(1024));
          },
        }),
      )) as typeof fetch;
    const dir = await makeSaveFolder(saveDir, 'H-1');
    const result = await savePackage({
      manifest: { files: [{ path: 'a', size: 2048, url: `${STORE}/x` }] },
      text: '',
      dir,
      instance: INSTANCE,
      fetching: endless,
    });
    expect(result.failed).toHaveLength(1);
    expect(pulled).toBeLessThan(10);
    expect(await readdir(dir)).toEqual(['handoff.md']);
  });

  it('a truncated download leaves no file behind', async () => {
    const result = await save([['a.txt', 'short', 100]]);
    expect(await readdir(result.dir)).toEqual(['handoff.md']);
    expect(result.failed).toHaveLength(1);
  });

  it('a download that breaks off leaves no file, and the others arrive', async () => {
    const dir = await makeSaveFolder(saveDir, 'H-1');
    let n = 0;
    const fetching = (async () => {
      n += 1;
      if (n === 1) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1));
              controller.error(new Error(`${STORE}/x?signature=abc`));
            },
          }),
        );
      }
      return new Response('two');
    }) as typeof fetch;
    const result = await savePackage({
      manifest: {
        files: [
          { path: 'a', size: 5, url: `${STORE}/a?signature=abc` },
          { path: 'b', size: 3, url: `${STORE}/b` },
        ],
      },
      text: 't',
      dir,
      instance: INSTANCE,
      fetching,
    });
    expect((await readdir(dir)).sort()).toEqual(['b', 'handoff.md']);
    expect(JSON.stringify(result)).not.toContain('signature');
  });

  it.each([['http://storage.example.test/a'], ['http://localhost:9000/a'], ['file:///etc/hosts']])(
    'does not fetch %s',
    async (url) => {
      const dir = await makeSaveFolder(saveDir, 'H-1');
      const { fetching } = pack([['a', 'x']]);
      const result = await savePackage({
        manifest: { files: [{ path: 'a', size: 1, url }] },
        text: 't',
        dir,
        instance: INSTANCE,
        fetching,
      });
      expect(asked).toEqual([]);
      expect(result.failed).toEqual([{ path: 'a', reason: expect.stringContaining('https') }]);
    },
  );

  it('reports a file with no download link, and a size that makes no sense', async () => {
    const dir = await makeSaveFolder(saveDir, 'H-1');
    const result = await savePackage({
      manifest: {
        files: [
          { path: 'a', size: 1, url: null },
          { path: 'b', size: -1, url: `${STORE}/0` },
          { path: 'c', size: 1.5, url: `${STORE}/0` },
        ],
      },
      text: 't',
      dir,
      instance: INSTANCE,
      fetching: pack([]).fetching,
    });
    expect(result.failed.map((one) => one.path)).toEqual(['a', 'b', 'c']);
    expect(await readdir(dir)).toEqual(['handoff.md']);
  });

  it('refuses a package of more than 1000 files whole', async () => {
    const many = Array.from({ length: 1001 }, (_, n) => [`f${n}`, 'x'] as [string, string]);
    await expect(save(many)).rejects.toThrow(/1000/);
    expect(asked).toEqual([]);
  });

  it.each(['CON', 'Con.txt', 'a/aux', 'nul.tar.gz', 'COM1', 'lpt9.log', 'x:stream', 'a./b', 'b '])(
    'on Windows skips %j, a name the system reads as something else',
    async (path) => {
      const result = await save([[path, 'x']], { platform: 'win32' });
      expect(result.skipped).toEqual([{ path, reason: expect.stringContaining('Windows') }]);
      expect(asked).toEqual([]);
    },
  );

  it('elsewhere takes such a name', async () => {
    const result = await save([['CON', 'x']], { platform: 'linux' });
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(result.dir, 'CON'))).toBe(true);
  });

  it('says no address of a file anywhere in what it reports', async () => {
    const result = await save([
      ['../a', 'x'],
      ['b', 'x', 5],
    ]);
    expect(JSON.stringify(result)).not.toContain('signature');
  });
});
