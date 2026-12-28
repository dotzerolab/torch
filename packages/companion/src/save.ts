// Saving a handoff package. The files come from somebody else, so nothing they say is taken on trust: each path is
// checked, everything lands in one new or empty folder under the save folder, no name replaces another, no link is
// written and none is gone through, no file is executable, and a download may not be longer than it was declared.
import { randomBytes } from 'node:crypto';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  MAX_FILES_PER_HANDOFF,
  numberedPath,
  planPackagePaths,
} from '@torch/shared/mutations/handoff-file';
import type { CompanionConfig } from './config.ts';
import { LocalRefusal } from './local-files.ts';
import { foldName } from './refused.ts';
import { transferUrl } from './urls.ts';

/** The file that holds the handoff's text. */
const TEXT_FILE = 'handoff.md';
const HANDOFF_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const NOT_EMPTY = 'the folder is not empty: choose another with save_to';

export type Manifest = { files: { path: string; size: number; url: string | null }[] };
export type Problem = { path: string; reason: string };
export type Saved = {
  /** What is on the disk now, from the folder of the save. */
  saved: string[];
  renamed: { path: string; as: string }[];
  /** Left out because of what they are called. */
  skipped: Problem[];
  /** Meant to be saved and not saved. */
  failed: Problem[];
};

const inside = (path: string) =>
  path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
const hidden = (path: string) => path.split(sep).some((name) => name.startsWith('.'));

/** A name as a disk may read it, without the dots and spaces some systems drop at the end. */
const plain = (name: string) => foldName(name.replace(/[. ]+$/, ''));
/** A `.git` folder would make the package a repository, with commands of its own. */
const isGit = (name: string) => plain(name) === '.git';
/** What is put here may be loaded by the project around it. */
const isModules = (name: string) => plain(name) === 'node_modules';
/** Tools read settings, and run commands, from hidden folders and from these files. */
const isHiddenFolder = (name: string) => name.startsWith('.') && name !== '.' && name !== '..';
const isToolFile = (name: string) => ['.envrc', '.mcp.json'].includes(plain(name));

const ELSEWHERE = "it can still be downloaded from the handoff's page";

/** Why a file of a package is left out for what it is called, or undefined when it may be saved. */
function leftOutName(path: string, platform: NodeJS.Platform): string | undefined {
  const names = path.split('/');
  const leaf = names.at(-1) as string;
  if (names.some(isGit)) return '.git folders are not saved';
  if (names.includes('~')) return 'a shell reads the name ~ as the home folder';
  if (names.some(isModules)) {
    return `node_modules is not saved, a project may load it: ${ELSEWHERE}`;
  }
  if (names.slice(0, -1).some(isHiddenFolder) || isToolFile(leaf)) {
    return `a tool may read or run it, so it is not saved: ${ELSEWHERE}`;
  }
  if (platform === 'win32' && names.some(windowsReads)) {
    return 'Windows would read this name as something else';
  }
  return undefined;
}

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
/** Names Windows reads as something else: devices, streams, trailing dots and spaces, short names of `.git`. */
const windowsReads = (name: string) =>
  WINDOWS_DEVICE.test(name) || /[:<>"|?*]|[. ]$/.test(name) || /^git~\d+$/i.test(name);

/**
 * The folder a save goes to, from the save folder, before anything is touched. `save_to` comes from a model that reads
 * other people's text: it stays under the save folder and out of hidden folders, where tools look for their settings.
 */
export function saveTarget(
  config: Pick<CompanionConfig, 'saveDir' | 'saveDirAsGiven'>,
  saveTo: string,
  handoffName: string,
): string {
  const { saveDir, saveDirAsGiven } = config;
  if (!saveDir) {
    throw new LocalRefusal(
      'there is no folder to save into: start the companion with --save-dir <folder>',
    );
  }
  if (saveTo === '' || saveTo === '.') {
    if (!HANDOFF_NAME.test(handoffName)) {
      throw new LocalRefusal('the handoff has a name that cannot be a folder: give save_to');
    }
    return handoffName;
  }
  const bases = isAbsolute(saveTo) ? [saveDir, saveDirAsGiven ?? saveDir] : [saveDir];
  const target = bases
    .map((base) => relative(base, resolve(base, saveTo)))
    .find((path) => inside(path));
  if (!target) throw new LocalRefusal('save_to must name a folder inside the save folder');
  // A folder literally named `~` invites a later "remove ~" that takes the home folder with it.
  if (target.split(sep).some((name) => name.startsWith('~'))) {
    throw new LocalRefusal(
      'save_to may not name a folder starting with ~: give a path from the save folder',
    );
  }
  if (hidden(target)) {
    throw new LocalRefusal(
      'save_to may not go through a hidden folder (a name starting with a dot)',
    );
  }
  if (target.split(sep).some(isModules)) {
    throw new LocalRefusal(
      'save_to may not go through node_modules: a project may load what is there',
    );
  }
  return target;
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** Makes the folder unless it is there; anything that is not a real folder under that name (a link too) is refused. */
async function folderAt(path: string, refusal: string): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw new LocalRefusal('the folder could not be created');
    if (!(await lstat(path)).isDirectory()) throw new LocalRefusal(refusal);
  }
}

/** Creates the folder of a save, one level at a time, and answers it as the disk spells it. It must be empty. */
export async function makeSaveFolder(saveDir: string, target: string): Promise<string> {
  const outside = 'save_to goes through a link or a file: choose another folder';
  let current = saveDir;
  for (const name of target.split(sep)) {
    current = join(current, name);
    await folderAt(current, outside);
  }
  const real = await realpath(current);
  const below = relative(saveDir, real);
  if (!inside(below) || hidden(below) || below.split(sep).some(isModules)) {
    throw new LocalRefusal(outside);
  }
  if ((await readdir(real)).length > 0) throw new LocalRefusal(NOT_EMPTY);
  return real;
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error) => codeOf(error) !== 'ENOENT',
  );

async function receive(
  fetching: typeof fetch,
  url: URL,
  size: number,
  into: FileHandle,
): Promise<void> {
  const response = await fetching(url, {
    redirect: 'error',
    headers: { 'accept-encoding': 'identity' },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new LocalRefusal(`the storage refused the download (HTTP ${response.status})`);
  }
  let received = 0;
  // Leaving the loop early cancels the download.
  for await (const chunk of response.body ?? []) {
    received += chunk.byteLength;
    if (received > size) throw new LocalRefusal('longer than its declared size');
    await into.writeFile(chunk);
  }
  if (received !== size) throw new LocalRefusal('shorter than its declared size');
}

/** Writes one file under a temporary name and then gives it its own; answers the name it got. */
async function writeOne(
  dir: string,
  target: string,
  url: URL,
  size: number,
  fetching: typeof fetch,
): Promise<string> {
  const folders = target.split('/');
  const leaf = folders.pop() as string;
  let parent = dir;
  for (const name of folders) {
    parent = join(parent, name);
    await folderAt(parent, 'a file has the name of one of its folders');
  }
  const real = await realpath(parent);
  if (real !== dir && !inside(relative(dir, real))) {
    throw new LocalRefusal('its folder changed while it was being saved');
  }

  const temporary = join(parent, `.${randomBytes(8).toString('hex')}.part`);
  const handle = await open(temporary, 'wx', 0o644);
  try {
    await receive(fetching, url, size, handle);
    await handle.close();
    // Looked at right before the name is given: a disk may read two different names as one.
    let name = leaf;
    for (let n = 2; await exists(join(parent, name)); n += 1) name = numberedPath(leaf, n);
    await rename(temporary, join(parent, name));
    return [...folders, name].join('/');
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function savePackage({
  manifest,
  text,
  dir,
  instance,
  fetching,
  platform = process.platform,
}: {
  manifest: Manifest;
  text: string;
  /** From `makeSaveFolder`. */
  dir: string;
  instance: string;
  fetching: typeof fetch;
  platform?: NodeJS.Platform | undefined;
}): Promise<Saved> {
  if (manifest.files.length > MAX_FILES_PER_HANDOFF) {
    throw new LocalRefusal(`the handoff lists more than ${MAX_FILES_PER_HANDOFF} files`);
  }
  // Written first and never over another: whoever creates it has the folder.
  try {
    await writeFile(join(dir, TEXT_FILE), text.endsWith('\n') ? text : `${text}\n`, {
      flag: 'wx',
      mode: 0o644,
    });
  } catch (error) {
    throw new LocalRefusal(codeOf(error) === 'EEXIST' ? NOT_EMPTY : 'the folder cannot be written');
  }

  const result: Saved = { saved: [TEXT_FILE], renamed: [], skipped: [], failed: [] };
  const candidates = manifest.files.filter((file) => {
    const reason = leftOutName(file.path, platform);
    if (reason) result.skipped.push({ path: file.path, reason });
    return !reason;
  });
  const { planned, skipped } = planPackagePaths(candidates, { reserved: [TEXT_FILE] });
  result.skipped.push(...skipped.map((path) => ({ path, reason: 'not a safe path' })));

  for (const { file, path, target } of planned) {
    const failed = (reason: string) => result.failed.push({ path: file.path, reason });
    if (file.url === null) {
      failed('there is no download link for it yet');
      continue;
    }
    if (!Number.isSafeInteger(file.size) || file.size < 0) {
      failed('its declared size is not valid');
      continue;
    }
    const url = transferUrl(file.url, instance);
    if (!url) {
      failed('the download address is not https');
      continue;
    }
    try {
      const written = await writeOne(dir, target, url, file.size, fetching);
      result.saved.push(written);
      if (written !== path) result.renamed.push({ path, as: written });
    } catch (error) {
      // Any other error may hold the address: it is not passed on.
      failed(error instanceof LocalRefusal ? error.message : 'it could not be saved');
    }
  }
  return result;
}
