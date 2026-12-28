// What the companion is told at start, checked before anything else happens. A refusal names the variable or the flag,
// never the value: a value may be a token, or a path of the person's computer.
import { realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, delimiter, dirname, join, parse, relative, resolve } from 'node:path';
import { foldName } from './refused.ts';
import { isLoopback } from './urls.ts';

export class ConfigError extends Error {}

export type CompanionConfig = {
  /** The origin of the instance; the endpoint is `/mcp` under it. */
  serverUrl: string;
  token: string;
  /** The folders files may be read from, as the disk spells them. Empty: nothing may be read. */
  roots: string[];
  /** The folder packages are saved into, as the disk spells it; null when there is none. */
  saveDir: string | null;
  /** The same folder as it was named, so a path through a linked name is understood. */
  saveDirAsGiven: string | null;
  /** What the person should know at start; goes to standard error. */
  notes: string[];
};

/** What the program knows about where it runs; tests give their own. */
export type System = { cwd: string; homes: string[] };

const TOKEN = /^trchp_[A-Za-z0-9_-]{43}$/;
const TOKEN_ELSEWHERE =
  'The token is read from the COMPANION_TOKEN environment variable only, never from an argument: arguments show in process lists.';
const FLAGS = new Set(['--server', '--root', '--save-dir']);

function thisSystem(): System {
  const homes = [homedir()];
  try {
    const { homedir: registered } = userInfo();
    if (registered) homes.push(registered);
  } catch {
    // No entry for this user: the one home folder is enough.
  }
  let cwd = '';
  try {
    cwd = process.cwd();
  } catch {
    // The folder it was started in no longer exists.
  }
  return { cwd, homes };
}

type Flags = { server?: string; roots: string[]; saveDir?: string };

function readFlags(argv: readonly string[]): Flags {
  const flags: Flags = { roots: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    const equals = argument.startsWith('--') ? argument.indexOf('=') : -1;
    const name = equals > 0 ? argument.slice(0, equals) : argument;
    if ((name.startsWith('--') && /token/i.test(name)) || /trch[a-z]?_/.test(argument)) {
      throw new ConfigError(TOKEN_ELSEWHERE);
    }
    if (!FLAGS.has(name)) {
      throw new ConfigError(
        `Argument ${index + 1} is not one this program takes. It takes --server, --root and --save-dir.`,
      );
    }
    let value: string | undefined;
    if (equals > 0) value = argument.slice(equals + 1);
    else {
      index += 1;
      value = argv[index];
    }
    if (!value) throw new ConfigError(`${name} needs a value.`);
    if (name === '--server') flags.server = value;
    else if (name === '--root') flags.roots.push(value);
    else flags.saveDir = value;
  }
  return flags;
}

function serverOrigin(raw: string): string {
  const refused = new ConfigError(
    'COMPANION_SERVER_URL (or --server) must be the address of the instance, such as https://tracker.example.com: https, or http for an instance on this computer.',
  );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refused;
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url));
  const extra = url.username || url.password || url.search || url.hash;
  if (!secure || extra || !['/', '/mcp', '/mcp/'].includes(url.pathname)) throw refused;
  return url.origin;
}

/** The folder as the disk spells it, or null when it is missing or not a folder. */
function folder(path: string): string | null {
  try {
    const real = realpathSync.native(path);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

const identity = (path: string): string | null => {
  try {
    const { dev, ino } = statSync(path);
    return `${dev}:${ino}`;
  } catch {
    return null;
  }
};

/**
 * True when reading "everything under here" takes in the home folder: the folder is the home folder, one above it, the
 * root of the disk, or another name of one of these. Folders are compared by what they are, not by how they are spelled.
 */
function holdsHome(real: string, homes: readonly string[]): boolean {
  if (dirname(real) === real) return true;
  const here = identity(real);
  return homes.some((given) => {
    const home = folder(given) ?? resolve(given);
    // A folder that holds the home folder under the same path below it: another name of the whole disk.
    const below = identity(join(real, relative(parse(home).root, home)));
    if (below !== null && below === identity(home)) return true;
    for (let up = home; ; up = dirname(up)) {
      if (identity(up) === here) return true;
      if (dirname(up) === up) return false;
    }
  });
}

/**
 * True when the folder is, or lies under, a folder of the home folder that keeps what programs keep for themselves: a
 * hidden one (settings, keys, caches) or `Library`.
 */
function inProgramFolder(real: string, homes: readonly string[]): boolean {
  const theirs = new Set(homes.map(identity));
  for (let at = real; dirname(at) !== at; at = dirname(at)) {
    if (theirs.has(identity(dirname(at)))) {
      const name = basename(at);
      return name.startsWith('.') || foldName(name) === 'library';
    }
  }
  return false;
}

/** True when a folder nobody named may not be read or written without being asked for. */
function tooWide(cwd: string, homes: readonly string[]): boolean {
  const real = folder(cwd);
  return !real || holdsHome(real, homes) || inProgramFolder(real, homes);
}

export function readCompanionConfig(
  env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[],
  system: System = thisSystem(),
): CompanionConfig {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new ConfigError(
      'NODE_TLS_REJECT_UNAUTHORIZED is 0, which turns certificate checking off: the token would be sent to anyone answering at the address. Unset it; for an instance with its own certificate authority, set NODE_EXTRA_CA_CERTS to that certificate.',
    );
  }
  const flags = readFlags(argv);
  const address = flags.server ?? env.COMPANION_SERVER_URL;
  if (!address) throw new ConfigError('Set COMPANION_SERVER_URL to the address of the instance.');
  const serverUrl = serverOrigin(address);
  const token = env.COMPANION_TOKEN?.trim();
  if (!token) throw new ConfigError('Set COMPANION_TOKEN to a personal token of the instance.');
  if (!TOKEN.test(token)) {
    throw new ConfigError('COMPANION_TOKEN is not a personal token: create one in the settings.');
  }

  const cwd = system.cwd;
  const wide = tooWide(cwd, system.homes);
  const named = flags.roots.length
    ? flags.roots
    : (env.COMPANION_ROOTS ?? '').split(delimiter).filter(Boolean);
  let roots: string[];
  if (named.length > 0) {
    roots = named.map((given, index) => {
      const real = folder(resolve(cwd, given));
      if (!real) {
        throw new ConfigError(
          `Folder number ${index + 1} of --root or COMPANION_ROOTS does not exist or is not a folder.`,
        );
      }
      return real;
    });
    roots = [...new Set(roots)];
  } else {
    roots = wide ? [] : [folder(cwd) as string];
  }

  let saveDir: string | null = null;
  let saveDirAsGiven: string | null = null;
  const namedSave = flags.saveDir ?? env.COMPANION_SAVE_DIR;
  if (namedSave) {
    saveDirAsGiven = resolve(cwd, namedSave);
    saveDir = folder(saveDirAsGiven);
    if (!saveDir) {
      throw new ConfigError('--save-dir or COMPANION_SAVE_DIR does not exist or is not a folder.');
    }
  } else if (!wide) {
    saveDirAsGiven = resolve(cwd);
    saveDir = folder(cwd);
  }

  const notes: string[] = [];
  const why =
    'it was started in the home folder, above it, at the root of the disk, or in a hidden or Library folder of the home folder';
  if (named.length > 0 && roots.some((root) => holdsHome(root, system.homes))) {
    notes.push(
      'A folder given with --root or COMPANION_ROOTS is the home folder or holds it: the whole home folder can be read, except what is refused by name.',
    );
  }
  if (roots.length === 0) {
    notes.push(`No folder may be read: ${why}. Add --root <folder> (or set COMPANION_ROOTS).`);
  }
  if (saveDir === null) {
    notes.push(`No folder to save into: ${why}. Add --save-dir <folder>.`);
  }

  return { serverUrl, token, roots, saveDir, saveDirAsGiven, notes };
}
