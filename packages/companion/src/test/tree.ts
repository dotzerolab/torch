// A temporary folder with invented files, for the tests that read and write the disk.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export async function temporaryTree(files: Record<string, string> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'companion-')));
  const at = (path: string) => join(base, path);
  async function write(path: string, content = 'invented') {
    await mkdir(dirname(at(path)), { recursive: true });
    await writeFile(at(path), content);
  }
  for (const [path, content] of Object.entries(files)) await write(path, content);
  return {
    base,
    at,
    write,
    folder: async (path: string) => {
      await mkdir(at(path), { recursive: true });
      return at(path);
    },
    remove: () => rm(base, { recursive: true, force: true }),
  };
}
export type Tree = Awaited<ReturnType<typeof temporaryTree>>;
