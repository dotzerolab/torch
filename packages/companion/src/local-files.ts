// Which files of this computer may leave it, and how one is opened so that what was checked is what is read.
//
// A path a tool call names is a request, not a fact: it is resolved by the system (which also gives the spelling of the
// disk), it must lie under an allowed folder, it must not be named like a secret, and it must be a regular file with
// one name. Listing only records what was seen. Before a byte is read the file is opened again, without following a
// link anywhere in its path where the system offers that, and everything is judged once more on the open file.
import { constants } from 'node:fs';
import { type FileHandle, lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { foldPathKey, safeRelativePath } from '@torch/shared/mutations/handoff-file';
import { inRefusedFolder, isRefusedName } from './refused.ts';

export const MAX_FILES = 1000;
/** How many names are looked at in all before a folder is called too large. */
const MAX_ENTRIES = 10_000;
/** The deepest a path inside a handoff may be. */
const MAX_DEPTH = 20;

/** The two calls a test can get in between of. */
export type Disk = {
  open: (path: string, flags: number) => Promise<FileHandle>;
  readdir: (path: string) => Promise<string[]>;
};
const DISK: Disk = { open: (path, flags) => open(path, flags), readdir: (path) => readdir(path) };

export type Found = {
  /** Where it is, as the system resolved it. */
  abs: string;
  /** How the person knows it: from the allowed folder (with the folder's name when there are several). */
  shown: string;
  /** The path it arrives under in the handoff. */
  as: string;
  size: number;
  dev: bigint;
  ino: bigint;
  modified: bigint;
};
export type LeftOut = { path: string; reason: string };
export type Collected =
  /** `folders`: one of the named paths was a folder, so the files were not named one by one. */
  | { ok: true; files: Found[]; leftOut: LeftOut[]; folders: boolean }
  | { ok: false; error: string; path?: string; leftOut?: LeftOut[] };

/** A refusal whose text holds nothing but what may be shown. */
export class LocalRefusal extends Error {
  readonly path: string | undefined;
  constructor(message: string, path?: string) {
    super(message);
    this.path = path;
  }
}

const REASON = {
  secret: 'looks like it holds secrets',
  link: 'symbolic link',
  special: 'not a regular file',
  names: 'has a second name elsewhere on the disk (a hard link)',
  empty: 'empty file',
  name: 'the name cannot be used in a handoff',
  deep: 'too deep',
  unreadable: 'could not be read',
} as const;
const NOT_THERE = 'not found in the allowed folders';
const CHANGED = 'the file changed while it was being sent';

const within = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

type Root = { path: string; label: string };

/** How a path is shown: from its allowed folder, never from the root of the disk. */
const shownFrom = (root: Root, path: string) => `${root.label}${relative(root.path, path)}`;

function isSecret(root: Root, path: string): boolean {
  const below = relative(root.path, path).split(sep);
  // The folders are refused wherever they are, the root's own path included; names count from the root down.
  return inRefusedFolder(path.split(sep)) || below.some((name) => isRefusedName(name));
}

type Walk = {
  disk: Disk;
  files: Found[];
  leftOut: LeftOut[];
  byPlace: Set<string>;
  byName: Set<string>;
  entries: number;
  folders: boolean;
};

/** Adds a regular file, or says why it cannot go (null when it was added or is there already). */
async function add(walk: Walk, root: Root, abs: string, as: string): Promise<string | null> {
  const stat = await lstat(abs, { bigint: true });
  if (!stat.isFile()) return stat.isSymbolicLink() ? REASON.link : REASON.special;
  if (stat.nlink > 1n) return REASON.names;
  if (stat.size === 0n) return REASON.empty;
  const checked = safeRelativePath(as);
  if (!checked.ok) return REASON.name;
  const place = `${abs}\0${checked.path}`;
  if (walk.byPlace.has(place)) return null;
  const key = foldPathKey(checked.path);
  if (walk.byName.has(key)) {
    throw new LocalRefusal(
      'two files would arrive under the same name: send them inside their folders, or one at a time',
      shownFrom(root, abs),
    );
  }
  if (walk.files.length >= MAX_FILES) {
    throw new LocalRefusal(`more than ${MAX_FILES} files: send less at once`);
  }
  walk.byPlace.add(place);
  walk.byName.add(key);
  walk.files.push({
    abs,
    shown: shownFrom(root, abs),
    as: checked.path,
    size: Number(stat.size),
    dev: stat.dev,
    ino: stat.ino,
    modified: stat.mtimeNs,
  });
  return null;
}

/**
 * The names in a folder, only if the folder was itself, and under no link, both before and after they were read: names
 * from somewhere else are never passed on.
 */
async function namesIn(walk: Walk, root: Root, dir: string): Promise<string[]> {
  const changed = new LocalRefusal(
    'a folder changed while it was being read',
    shownFrom(root, dir),
  );
  const look = async () => {
    const stat = await lstat(dir, { bigint: true });
    if (!stat.isDirectory() || (await realpath(dir)) !== dir) throw changed;
    return stat;
  };
  const before = await look();
  const names = await walk.disk.readdir(dir);
  const after = await look();
  if (before.dev !== after.dev || before.ino !== after.ino) throw changed;
  return names.sort();
}

async function walkFolder(
  walk: Walk,
  root: Root,
  dir: string,
  prefix: string,
  depth: number,
): Promise<void> {
  for (const name of await namesIn(walk, root, dir)) {
    walk.entries += 1;
    if (walk.entries > MAX_ENTRIES) {
      throw new LocalRefusal(
        `more than ${MAX_ENTRIES} entries in the folders: send less at once`,
        shownFrom(root, dir),
      );
    }
    const abs = join(dir, name);
    const shown = shownFrom(root, abs);
    const as = prefix ? `${prefix}/${name}` : name;
    try {
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) {
        walk.leftOut.push({ path: shown, reason: REASON.link });
      } else if (isSecret(root, abs)) {
        walk.leftOut.push({
          path: stat.isDirectory() ? `${shown}/` : shown,
          reason: REASON.secret,
        });
      } else if (stat.isDirectory()) {
        if (depth >= MAX_DEPTH) walk.leftOut.push({ path: `${shown}/`, reason: REASON.deep });
        else await walkFolder(walk, root, abs, as, depth + 1);
      } else {
        const reason = await add(walk, root, abs, as);
        if (reason) walk.leftOut.push({ path: shown, reason });
      }
    } catch (error) {
      if (error instanceof LocalRefusal) throw error;
      walk.leftOut.push({ path: shown, reason: REASON.unreadable });
    }
  }
}

async function collectOne(
  walk: Walk,
  roots: readonly Root[],
  given: string,
  position: number,
): Promise<void> {
  const requested = resolve((roots[0] as Root).path, given);
  const nowhere = new LocalRefusal(NOT_THERE, `path ${position}`);
  let abs: string;
  try {
    // The system's own resolution: links followed, and each name spelled as the disk has it.
    abs = await realpath(requested);
  } catch {
    throw nowhere;
  }
  const root = roots.find((one) => within(one.path, abs));
  if (!root) throw nowhere;
  const shown = shownFrom(root, abs) || '.';
  if (isSecret(root, abs) || isRefusedName(basename(requested))) {
    throw new LocalRefusal(`refused: ${REASON.secret}`, shown);
  }
  try {
    const stat = await lstat(abs);
    if (stat.isDirectory()) {
      walk.folders = true;
      await walkFolder(walk, root, abs, basename(abs), 1);
      return;
    }
    const reason = await add(walk, root, abs, basename(abs));
    if (reason) throw new LocalRefusal(`refused: ${reason}`, shown);
  } catch (error) {
    if (error instanceof LocalRefusal) throw error;
    throw new LocalRefusal(REASON.unreadable, shown);
  }
}

/** Every file the given paths stand for, or why nothing is sent. Nothing is read: names and sizes only. */
export async function collectFiles(
  paths: readonly string[],
  roots: readonly string[],
  disk: Disk = DISK,
): Promise<Collected> {
  if (roots.length === 0) {
    return {
      ok: false,
      error: 'no folder may be read: start the companion with --root <folder> (or COMPANION_ROOTS)',
    };
  }
  const names = roots.map((path) => basename(path));
  // With several folders each is named; two of one name are numbered in the order they were given.
  const label = (index: number) => {
    if (roots.length === 1) return '';
    const name = names[index] as string;
    const nth = names.slice(0, index + 1).filter((other) => other === name).length;
    const shared = names.filter((other) => other === name).length > 1;
    return shared ? `${name} (${nth})/` : `${name}/`;
  };
  const named: Root[] = roots.map((path, index) => ({ path, label: label(index) }));
  const walk: Walk = {
    disk,
    files: [],
    leftOut: [],
    byPlace: new Set(),
    byName: new Set(),
    entries: 0,
    folders: false,
  };
  try {
    for (const [index, given] of paths.entries()) await collectOne(walk, named, given, index + 1);
  } catch (error) {
    if (!(error instanceof LocalRefusal)) throw error;
    return { ok: false, error: error.message, ...(error.path ? { path: error.path } : {}) };
  }
  if (walk.files.length === 0) {
    return { ok: false, error: 'there is no file to send', leftOut: walk.leftOut };
  }
  return { ok: true, files: walk.files, leftOut: walk.leftOut, folders: walk.folders };
}

// macOS: refuse a link in any folder of the path, not only in the last name. Node gives the flag no constant.
const O_NOFOLLOW_ANY = 0x20000000;
const noFollow = process.platform === 'darwin' ? O_NOFOLLOW_ANY : (constants.O_NOFOLLOW ?? 0);

/** Where an open file is, as Linux knows it; null where the system does not say. */
async function placeOf(handle: FileHandle): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    return await readlink(`/proc/self/fd/${handle.fd}`);
  } catch {
    return null;
  }
}

/**
 * Opens a collected file and judges the open file: the same file that was looked at, still regular, of the same size,
 * and still where it was with no link on the way. Size and content are then read from this handle only. The caller
 * closes it.
 */
export async function openChecked(file: Found, disk: Disk = DISK): Promise<FileHandle> {
  const changed = new LocalRefusal(CHANGED, file.shown);
  let handle: FileHandle;
  try {
    // Never waits: opening a FIFO for reading would block until somebody writes.
    handle = await disk.open(file.abs, constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
  } catch {
    throw changed;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    const same = (other: { dev: bigint; ino: bigint }) =>
      other.dev === opened.dev && other.ino === opened.ino;
    if (!opened.isFile() || !same(file) || opened.nlink > 1n) throw changed;
    if (opened.size !== BigInt(file.size)) throw changed;
    const place = await placeOf(handle);
    if (place !== null && place !== file.abs) throw changed;
    if ((await realpath(file.abs)) !== file.abs) throw changed;
    if (!same(await lstat(file.abs, { bigint: true }))) throw changed;
    return handle;
  } catch {
    await handle.close();
    throw changed;
  }
}
