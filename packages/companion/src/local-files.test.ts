import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { link, lstat, open, readdir, rename, symlink, unlink } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Collected, collectFiles, type Disk, type Found, openChecked } from './local-files.ts';
import { EXAMPLES } from './test/refused-examples.ts';
import { type Tree, temporaryTree } from './test/tree.ts';

// The roots are temporary folders; "outside" is another folder beside them. Nothing real is read.
let tree: Tree;
let root: string;

beforeEach(async () => {
  tree = await temporaryTree({
    'a/b/root/notes.txt': 'notes',
    'a/b/root/docs/guide.md': 'guide',
    'a/b/root/docs/deep/more.md': 'more',
    'a/etc/passwd': 'invented accounts',
    'outside/secret.txt': 'invented secret',
    'home/.ssh/id_rsa': 'invented key',
  });
  root = tree.at('a/b/root');
});
afterEach(async () => {
  await tree.remove();
});

const collect = (paths: string[], roots: string[] = [root], disk?: Disk) =>
  collectFiles(paths, roots, disk);

async function files(paths: string[], roots?: string[]): Promise<Found[]> {
  const result = await collect(paths, roots);
  if (!result.ok) throw new Error(`refused: ${result.error} ${result.path ?? ''}`);
  return result.files;
}

async function refusal(paths: string[], roots?: string[]) {
  const result = await collect(paths, roots);
  if (result.ok) throw new Error('nothing was refused');
  return result;
}

const sent = (result: Collected) => (result.ok ? result.files.map((file) => file.as) : []);
const leftOut = (result: Collected) =>
  Object.fromEntries((result.leftOut ?? []).map((entry) => [entry.path, entry.reason]));

describe('what is collected', () => {
  it('a file keeps its name; a folder keeps its own name and what is under it', async () => {
    const found = await files(['notes.txt', 'docs']);
    expect(found.map((file) => [file.as, file.shown, file.size])).toEqual([
      ['notes.txt', 'notes.txt', 5],
      ['docs/deep/more.md', 'docs/deep/more.md', 4],
      ['docs/guide.md', 'docs/guide.md', 5],
    ]);
  });

  it('a path below the root is shown from the root, and arrives under the name it was given by', async () => {
    const [file] = await files(['docs/deep']);
    expect(file).toMatchObject({ shown: 'docs/deep/more.md', as: 'deep/more.md' });
  });

  it('takes absolute paths, and paths of a second root', async () => {
    await tree.write('second/x.txt', 'x');
    const found = await files([tree.at('second/x.txt')], [root, tree.at('second')]);
    expect(found.map((file) => [file.as, file.shown])).toEqual([['x.txt', 'second/x.txt']]);
  });

  it('two roots with the same last name are told apart', async () => {
    await tree.write('one/app/x.txt', 'x');
    await tree.write('two/app/y.txt', 'y');
    const found = await files(
      [tree.at('one/app/x.txt'), tree.at('two/app/y.txt')],
      [tree.at('one/app'), tree.at('two/app')],
    );
    expect(found.map((file) => file.shown)).toEqual(['app (1)/x.txt', 'app (2)/y.txt']);
  });

  it('the same file named twice goes once', async () => {
    expect(await files(['notes.txt', './notes.txt'])).toHaveLength(1);
  });

  it('two files that would arrive under one name are refused', async () => {
    await tree.write('a/b/root/other/NOTES.txt', 'x');
    expect((await refusal(['notes.txt', 'other/NOTES.txt'])).error).toContain('same name');
  });
});

describe('nothing outside the allowed folders', () => {
  it('~/.ssh/id_rsa is refused', async () => {
    const result = await refusal([tree.at('home/.ssh/id_rsa')]);
    expect(result.path).toBe('path 1');
    expect(JSON.stringify(result)).not.toContain('invented');
    expect(JSON.stringify(result)).not.toContain(tree.base);
  });

  it('../../etc/passwd from a root is refused', async () => {
    const result = await refusal(['notes.txt', '../../etc/passwd']);
    expect(result.path).toBe('path 2');
    expect(JSON.stringify(result)).not.toContain('passwd');
  });

  it('answers the same for a file that is outside and one that is nowhere', async () => {
    const outside = await refusal([tree.at('outside/secret.txt')]);
    const nowhere = await refusal([tree.at('outside/no-such-file.txt')]);
    expect(outside).toEqual(nowhere);
  });

  it('a folder whose name only begins like the root is outside it', async () => {
    await tree.write('a/b/root-two/x.txt', 'x');
    await refusal([tree.at('a/b/root-two/x.txt')]);
  });

  it('a symlink inside a root pointing outside is refused', async () => {
    await symlink(tree.at('outside/secret.txt'), tree.at('a/b/root/innocent.txt'));
    await symlink(tree.at('outside'), tree.at('a/b/root/docs/elsewhere'));
    await refusal(['innocent.txt']);
    await refusal(['docs/elsewhere']);
    await refusal(['docs/elsewhere/secret.txt']);
  });

  it('inside a sent folder a symlink is left out, wherever it points, and said', async () => {
    await symlink(tree.at('outside'), tree.at('a/b/root/docs/elsewhere'));
    await symlink('guide.md', tree.at('a/b/root/docs/alias.md'));
    const result = await collect(['docs']);
    expect(sent(result)).toEqual(['docs/deep/more.md', 'docs/guide.md']);
    expect(leftOut(result)).toEqual({
      'docs/alias.md': 'symbolic link',
      'docs/elsewhere': 'symbolic link',
    });
  });

  it('with no root nothing is read, and the way to add one is said', async () => {
    expect((await refusal(['notes.txt'], [])).error).toContain('--root');
  });
});

describe('only regular files', () => {
  it('a FIFO is refused when named, and left out of a folder', async () => {
    execFileSync('mkfifo', [tree.at('a/b/root/docs/pipe')]);
    expect((await refusal(['docs/pipe'])).error).toContain('regular file');
    const result = await collect(['docs']);
    expect(leftOut(result)).toEqual({ 'docs/pipe': 'not a regular file' });
  });

  it('a file with a second name elsewhere is refused', async () => {
    await link(tree.at('outside/secret.txt'), tree.at('a/b/root/docs/copy.txt'));
    expect((await refusal(['docs/copy.txt'])).error).toContain('second name');
    expect(leftOut(await collect(['docs']))['docs/copy.txt']).toContain('second name');
  });

  it('an empty file is refused when named, and left out of a folder', async () => {
    await tree.write('a/b/root/docs/empty.txt', '');
    expect((await refusal(['docs/empty.txt'])).error).toContain('empty');
    expect(leftOut(await collect(['docs']))).toEqual({ 'docs/empty.txt': 'empty file' });
  });
});

describe('secret names', () => {
  const names = Object.values(EXAMPLES).flat();

  it.each(['lower', 'upper'])(
    'named directly each is refused, and inside a folder left out and listed (%s case)',
    async (kind) => {
      const spelled = names.map((name) => (kind === 'upper' ? name.toUpperCase() : name));
      for (const name of spelled) await tree.write(`a/b/root/bundle/${name}`, 'x');
      await tree.write('a/b/root/bundle/kept.txt', 'x');

      for (const name of spelled) {
        const result = await refusal([`bundle/${name}`]);
        expect(result.error).toContain('secrets');
        expect(result.path).toBe(`bundle/${name}`);
      }
      const result = await collect(['bundle']);
      expect(sent(result)).toEqual(['bundle/kept.txt']);
      expect(Object.keys(leftOut(result)).sort()).toEqual(
        spelled.map((name) => `bundle/${name}`).sort(),
      );
    },
  );

  it.each([
    '.env',
    '.ssh',
    '.aws',
    '.gnupg',
    '.git',
    '.kube',
    '.docker',
    '.azure',
    '.config/gcloud',
    '.config/gh',
    '.config/op',
    '.password-store',
    '.terraform.d',
  ])(
    'a folder %s is left out whole, its files not named, and refused when named',
    async (folder) => {
      await tree.write(`a/b/root/bundle/${folder}/inside.txt`, 'x');
      await tree.write('a/b/root/bundle/kept.txt', 'x');
      const result = await collect(['bundle']);
      expect(sent(result)).toEqual(['bundle/kept.txt']);
      expect(leftOut(result)).toEqual({
        [`bundle/${folder}/`]: expect.stringContaining('secrets'),
      });
      await refusal([`bundle/${folder}`]);
      await refusal([`bundle/${folder}/inside.txt`]);
    },
  );

  it('asked in another spelling, a secret folder is still refused', async () => {
    await tree.write('a/b/root/.ssh/known', 'x');
    // On a disk that ignores case these reach the file; elsewhere they reach nothing. Refused either way.
    await refusal(['.SSH/KNOWN']);
    await refusal(['.\u017Fsh/known']);
  });

  it('a link with a harmless name to a secret file is refused', async () => {
    await tree.write('a/b/root/.env', 'x');
    await symlink('.env', tree.at('a/b/root/settings.txt'));
    expect((await refusal(['settings.txt'])).error).toContain('secrets');
  });

  it('a root that is itself a secret folder gives nothing', async () => {
    await refusal(['id_rsa'], [tree.at('home/.ssh')]);
    await tree.write('home/.ssh/config', 'x');
    await refusal(['config'], [tree.at('home/.ssh')]);
    await refusal(['.'], [tree.at('home/.ssh')]);
  });

  it('a folder with nothing left to send says what was left out', async () => {
    await tree.write('a/b/root/only/.env', 'x');
    const result = await refusal(['only']);
    expect(result.error).toContain('no file');
    expect(result.leftOut).toEqual([{ path: 'only/.env', reason: expect.any(String) }]);
  });
});

describe('the limits', () => {
  it('a folder of 1,001 files is refused', async () => {
    for (let n = 0; n <= 1000; n += 1) await tree.write(`a/b/root/many/f${n}.txt`, 'x');
    expect((await refusal(['many'])).error).toContain('1000');
  }, 60_000);

  it('a folder with a very large number of entries is refused before it is all walked', async () => {
    for (let n = 0; n <= 10_000; n += 1) await tree.folder(`a/b/root/wide/d${n}`);
    expect((await refusal(['wide'])).error).toContain('entries');
  }, 60_000);

  it('a name a handoff cannot carry is left out and said', async () => {
    await tree.write('a/b/root/odd/a\\b.txt', 'x');
    await tree.write('a/b/root/odd/ok.txt', 'x');
    const result = await collect(['odd']);
    expect(sent(result)).toEqual(['odd/ok.txt']);
    expect(leftOut(result)['odd/a\\b.txt']).toContain('name');
  });
});

describe('opening what was checked', () => {
  const swapping = (swap: () => Promise<void>): Disk => ({
    readdir,
    open: async (path, flags) => {
      await swap();
      return open(path, flags);
    },
  });

  async function one(path: string): Promise<Found> {
    const [file] = await files([path]);
    return file as Found;
  }

  async function read(file: Found, disk?: Disk): Promise<string> {
    const handle = await openChecked(file, disk);
    try {
      return (await handle.readFile()).toString();
    } finally {
      await handle.close();
    }
  }

  it('gives the file that was checked', async () => {
    expect(await read(await one('notes.txt'))).toBe('notes');
  });

  it('a file swapped for a link between the check and the open is refused', async () => {
    const file = await one('notes.txt');
    const disk = swapping(async () => {
      await unlink(tree.at('a/b/root/notes.txt'));
      await symlink(tree.at('outside/secret.txt'), tree.at('a/b/root/notes.txt'));
    });
    await expect(read(file, disk)).rejects.toThrow(/changed/);
  });

  it('a folder swapped for a link between the check and the open is refused', async () => {
    const file = await one('docs/guide.md');
    await tree.write('outside/docs/guide.md', 'other');
    const disk = swapping(async () => {
      await rename(tree.at('a/b/root/docs'), tree.at('a/b/root/docs-gone'));
      await symlink(tree.at('outside/docs'), tree.at('a/b/root/docs'));
    });
    await expect(read(file, disk)).rejects.toThrow(/changed/);
  });

  it('a check that was itself taken through a swapped folder does not open', async () => {
    // As if the folder had been a link already when the file was looked at: the numbers match the outside file.
    await tree.write('outside/docs/guide.md', 'other');
    const file = await one('docs/guide.md');
    await rename(tree.at('a/b/root/docs'), tree.at('a/b/root/docs-gone'));
    await symlink(tree.at('outside/docs'), tree.at('a/b/root/docs'));
    const outside = await lstat(tree.at('outside/docs/guide.md'), { bigint: true });
    await expect(read({ ...file, dev: outside.dev, ino: outside.ino, size: 5 })).rejects.toThrow(
      /changed/,
    );
  });

  it('where an open cannot refuse links, the file is looked at again after it is opened', async () => {
    await tree.write('outside/docs/guide.md', 'other');
    const file = await one('docs/guide.md');
    await rename(tree.at('a/b/root/docs'), tree.at('a/b/root/docs-gone'));
    await symlink(tree.at('outside/docs'), tree.at('a/b/root/docs'));
    const outside = await lstat(tree.at('outside/docs/guide.md'), { bigint: true });
    const anyOpen: Disk = { readdir, open: (path) => open(path, constants.O_RDONLY) };
    await expect(
      read({ ...file, dev: outside.dev, ino: outside.ino, size: 5 }, anyOpen),
    ).rejects.toThrow(/changed/);
  });

  it('a file swapped for another file is refused', async () => {
    const file = await one('notes.txt');
    await tree.write('a/b/root/new.txt', 'notes');
    const disk = swapping(async () => {
      await rename(tree.at('a/b/root/new.txt'), tree.at('a/b/root/notes.txt'));
    });
    await expect(read(file, disk)).rejects.toThrow(/changed/);
  });

  it('a file swapped for a FIFO is refused, without waiting for a writer', async () => {
    const file = await one('notes.txt');
    const disk = swapping(async () => {
      await unlink(tree.at('a/b/root/notes.txt'));
      execFileSync('mkfifo', [tree.at('a/b/root/notes.txt')]);
    });
    await expect(read(file, disk)).rejects.toThrow(/changed/);
  });

  it('a file that changed size is refused', async () => {
    const file = await one('notes.txt');
    await tree.write('a/b/root/notes.txt', 'notes and more');
    await expect(read(file)).rejects.toThrow(/changed/);
  });

  it('opens without following a link', async () => {
    const file = await one('notes.txt');
    let used = 0;
    await read(file, {
      readdir,
      open: (path, flags) => {
        used = flags;
        return open(path, flags);
      },
    });
    const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW;
    expect(used & noFollow).toBe(noFollow);
    expect(used & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
  });

  it('a folder swapped while it is listed is refused, and the outside names are not said', async () => {
    await tree.write('outside/list/outside-name.txt', 'x');
    const disk: Disk = {
      open,
      readdir: (async (path: string) => {
        if (path === tree.at('a/b/root/docs')) {
          await rename(path, tree.at('a/b/root/docs-gone'));
          await symlink(tree.at('outside/list'), path);
        }
        return readdir(path);
      }) as Disk['readdir'],
    };
    const result = await collect(['docs'], [root], disk);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('outside-name');
  });
});
