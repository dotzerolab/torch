import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSecret } from '../../../apps/server/src/tokens/format.ts';
import { type CompanionConfig, ConfigError, readCompanionConfig } from './config.ts';

// Every folder here is invented under the temporary folder; the "home folder" is one of them.
let base: string;
let home: string;
let project: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'companion-config-')));
  home = join(base, 'Users', 'ada');
  project = join(home, 'Project');
  await mkdir(project, { recursive: true });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const token = () => generateSecret('personal').secret;
const env = (more: Record<string, string | undefined> = {}) => ({
  COMPANION_SERVER_URL: 'https://tracker.example.test',
  COMPANION_TOKEN: token(),
  ...more,
});
const read = (
  more: Record<string, string | undefined> = {},
  argv: string[] = [],
  cwd: string = project,
): CompanionConfig => readCompanionConfig(env(more), argv, { cwd, homes: [home] });

/** The message of the refusal; fails when nothing is refused. */
function refusal(
  more: Record<string, string | undefined> = {},
  argv: string[] = [],
  cwd: string = project,
): string {
  try {
    read(more, argv, cwd);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('nothing was refused');
}

describe('the token', () => {
  it.each(['--token', '--token=', '--companion-token=', '--access-token=', ''])(
    'a token in a flag (%j) is refused with a message saying to use the env variable',
    (flag) => {
      const secret = token();
      const argv = flag === '--token' ? [flag, secret] : [`${flag}${secret}`];
      const message = refusal({}, argv);
      expect(message).toContain('COMPANION_TOKEN');
      expect(message).not.toContain(secret);
      expect(message).not.toContain(secret.slice(6, 20));
    },
  );

  it('a token flag is refused even when the variable is set too', () => {
    expect(refusal({}, ['--token=x'])).toContain('COMPANION_TOKEN');
  });

  it('a missing token names the variable', () => {
    expect(refusal({ COMPANION_TOKEN: undefined })).toContain('COMPANION_TOKEN');
    expect(refusal({ COMPANION_TOKEN: '' })).toContain('COMPANION_TOKEN');
  });

  it.each(['trch_', 'trcha_', 'trchr_', 'trchc_', 'Bearer trchp_', ''])(
    'a value that is not a personal token (%j + 43) is refused without showing it',
    (prefix) => {
      const body = randomBytes(32).toString('base64url');
      const value = `${prefix}${body}`;
      const message = refusal({ COMPANION_TOKEN: value });
      expect(message).toContain('COMPANION_TOKEN');
      expect(message).not.toContain(body);
    },
  );

  it('accepts a personal token as the server makes it', () => {
    const secret = token();
    expect(read({ COMPANION_TOKEN: secret }).token).toBe(secret);
  });
});

describe('the server address', () => {
  it.each([
    ['https://tracker.example.test', 'https://tracker.example.test'],
    ['https://tracker.example.test/', 'https://tracker.example.test'],
    ['https://tracker.example.test/mcp', 'https://tracker.example.test'],
    ['https://tracker.example.test:8443/mcp/', 'https://tracker.example.test:8443'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://127.0.0.1:3000/mcp', 'http://127.0.0.1:3000'],
    ['http://[::1]:3000', 'http://[::1]:3000'],
  ])('accepts %s', (given, origin) => {
    expect(read({ COMPANION_SERVER_URL: given }).serverUrl).toBe(origin);
  });

  it('http on a non-loopback host is refused', () => {
    expect(refusal({ COMPANION_SERVER_URL: 'http://tracker.example.test' })).toContain('https');
  });

  it.each([
    'http://10.0.0.5:3000',
    'http://192.168.1.10',
    'http://localhost.example.test',
    'http://127.0.0.1.example.test',
    'ftp://tracker.example.test',
    'file:///tmp/x',
    'tracker.example.test',
    'not a url',
    'https://user:hunter2@tracker.example.test',
    'https://tracker.example.test/?a=1',
    'https://tracker.example.test/#x',
    'https://tracker.example.test/api',
  ])('refuses %s without showing it', (given) => {
    const message = refusal({ COMPANION_SERVER_URL: given });
    expect(message).toContain('COMPANION_SERVER_URL');
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain(given);
  });

  it('--server wins over the variable, in both forms', () => {
    expect(read({}, ['--server', 'https://one.example.test']).serverUrl).toBe(
      'https://one.example.test',
    );
    expect(read({}, ['--server=https://two.example.test']).serverUrl).toBe(
      'https://two.example.test',
    );
  });

  it('a missing address names the variable', () => {
    expect(refusal({ COMPANION_SERVER_URL: undefined })).toContain('COMPANION_SERVER_URL');
  });
});

describe('certificate checking', () => {
  it('does not start while NODE_TLS_REJECT_UNAUTHORIZED is 0, and says what to use instead', () => {
    const message = refusal({ NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    expect(message).toContain('NODE_TLS_REJECT_UNAUTHORIZED');
    expect(message).toContain('NODE_EXTRA_CA_CERTS');
  });

  it('starts when it is 1', () => {
    expect(read({ NODE_TLS_REJECT_UNAUTHORIZED: '1' }).roots).toEqual([project]);
  });
});

describe('other arguments', () => {
  it.each([['--verbose'], ['--root'], ['--server'], ['--save-dir'], ['some/path']])(
    'refuses %j',
    (argument) => {
      refusal({}, [argument]);
    },
  );

  it('does not repeat what it was given', () => {
    expect(refusal({}, ['--header=Authorization: Bearer abc123'])).not.toContain('abc123');
    expect(refusal({}, ['abc123'])).not.toContain('abc123');
  });
});

describe('the folders that may be read', () => {
  it('is the folder it was started in', () => {
    const config = read();
    expect(config.roots).toEqual([project]);
    expect(config.saveDir).toBe(project);
    expect(config.notes).toEqual([]);
  });

  it('roots resolve symlinks', async () => {
    const real = join(base, 'real');
    await mkdir(real);
    await symlink(real, join(base, 'alias'));
    expect(read({}, ['--root', join(base, 'alias')]).roots).toEqual([real]);
    expect(read({}, ['--save-dir', join(base, 'alias')]).saveDir).toBe(real);
  });

  it('takes several --root flags, relative ones from where it was started', async () => {
    await mkdir(join(project, 'a'));
    await mkdir(join(project, 'b'));
    expect(read({}, ['--root', 'a', '--root=b', '--root', 'a']).roots).toEqual([
      join(project, 'a'),
      join(project, 'b'),
    ]);
  });

  it('takes COMPANION_ROOTS as a path list; the flags win over it', async () => {
    await mkdir(join(project, 'a'));
    await mkdir(join(project, 'b'));
    const list = [join(project, 'a'), '', join(project, 'b')].join(delimiter);
    expect(read({ COMPANION_ROOTS: list }).roots).toEqual([join(project, 'a'), join(project, 'b')]);
    expect(read({ COMPANION_ROOTS: list }, ['--root', 'a']).roots).toEqual([join(project, 'a')]);
  });

  it('a root that is missing or not a folder stops the start, naming its position only', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(project, 'file.txt'), 'x');
    for (const bad of ['missing-folder-name', 'file.txt']) {
      const message = refusal({}, ['--root', bad]);
      expect(message).toContain('1');
      expect(message).not.toContain(bad);
    }
  });

  it('--save-dir and COMPANION_SAVE_DIR set the save folder', async () => {
    await mkdir(join(project, 'in'));
    expect(read({}, ['--save-dir', 'in']).saveDir).toBe(join(project, 'in'));
    expect(read({ COMPANION_SAVE_DIR: join(project, 'in') }).saveDir).toBe(join(project, 'in'));
  });

  const wide: [string, () => string | Promise<string>][] = [
    ['the home folder', () => home],
    ['the parent of the home folder', () => join(base, 'Users')],
    ['a folder further above the home folder', () => base],
    ['the root of the disk', () => parse(base).root],
    [
      'a link to the home folder',
      async () => {
        await symlink(home, join(base, 'shortcut'));
        return join(base, 'shortcut');
      },
    ],
  ];

  it.each(wide)('started in %s, it has no root and says so', async (_name, where) => {
    const config = read({}, [], await where());
    expect(config.roots).toEqual([]);
    expect(config.saveDir).toBeNull();
    expect(config.notes.join('\n')).toContain('--root');
    expect(config.notes.join('\n')).not.toContain(base);
  });

  it('started in the home folder spelled in another case, it has no root', async () => {
    // Only a disk that ignores case has this second name; elsewhere there is nothing to check.
    const other = join(base, 'USERS', 'ADA');
    const { existsSync } = await import('node:fs');
    if (!existsSync(other)) return;
    expect(read({}, [], other).roots).toEqual([]);
  });

  it('knows the home folder by both of its names when they differ', async () => {
    const second = join(base, 'elsewhere');
    await mkdir(second);
    const config = readCompanionConfig(env(), [], { cwd: second, homes: [home, second] });
    expect(config.roots).toEqual([]);
  });

  it.each(['.config', '.config/x', '.ssh', 'Library', 'library/Application Support/x'])(
    'started in %s below the home folder, it has no root',
    async (below) => {
      const where = join(home, below);
      await mkdir(where, { recursive: true });
      const config = read({}, [], where);
      expect(config.roots).toEqual([]);
      expect(config.saveDir).toBeNull();
      expect(config.notes.join('\n')).toContain('--root');
      expect(config.notes.join('\n')).not.toContain(base);
    },
  );

  it.each(['Project/.worktrees/one', 'Project/Library', 'work/.cache'])(
    'started in %s, a hidden or library folder further down, it takes the folder',
    async (below) => {
      const where = join(home, below);
      await mkdir(where, { recursive: true });
      expect(read({}, [], where).roots).toEqual([where]);
    },
  );

  it.each([
    ['the home folder', () => home],
    ['a folder above it', () => base],
  ])('says so when a root named on purpose is %s', (_name, where) => {
    const config = read({}, ['--root', where()]);
    expect(config.roots).toEqual([where()]);
    expect(config.notes.join('\n')).toContain('whole home folder');
    expect(config.notes.join('\n')).not.toContain(base);
  });

  it('says nothing of the home folder for a root below it', () => {
    expect(read({}, ['--root', project]).notes).toEqual([]);
  });

  it('a root named on purpose is taken, even the home folder', () => {
    const config = read({}, ['--root', home], home);
    expect(config.roots).toEqual([home]);
    // The save folder is still not chosen for the person.
    expect(config.saveDir).toBeNull();
  });

  it('a save folder named on purpose is taken when started in the home folder', () => {
    expect(read({}, ['--save-dir', project], home).saveDir).toBe(project);
  });
});
