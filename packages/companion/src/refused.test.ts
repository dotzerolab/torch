import { describe, expect, it } from 'vitest';
import { inRefusedFolder, isRefusedName, REFUSED_FOLDERS, REFUSED_NAMES } from './refused.ts';
import { EXAMPLES } from './test/refused-examples.ts';

describe('names that hold secrets', () => {
  it('every entry of the list has an example here, and no other', () => {
    expect(Object.keys(EXAMPLES).sort()).toEqual([...REFUSED_NAMES].sort());
  });

  it.each(Object.values(EXAMPLES).flat())('%s is refused in lower and upper case', (name) => {
    expect(isRefusedName(name)).toBe(true);
    expect(isRefusedName(name.toUpperCase())).toBe(true);
  });

  it.each([
    'environment.ts',
    'env.md',
    'history.md',
    'secretsanta.md',
    'keyboard.ts',
    'service-account.md',
    'mcp.json',
    'keys.ts',
    'monkey',
    'pem.txt',
    'key.md',
    'credential.md',
    'id_rsb',
    'npmrc',
    'tfstate.md',
    'notes.p12.txt',
  ])('%s is not', (name) => {
    expect(isRefusedName(name)).toBe(false);
  });

  it('has the folders of the list', () => {
    expect([...REFUSED_FOLDERS].sort()).toEqual(
      [
        '.aws',
        '.azure',
        '.config/gcloud',
        '.config/gh',
        '.config/op',
        '.docker',
        '.git',
        '.gnupg',
        '.kube',
        '.password-store',
        '.ssh',
        '.terraform.d',
      ].sort(),
    );
  });

  it.each(REFUSED_FOLDERS)('%s is refused anywhere in a path, in both cases', (folder) => {
    const segments = ['home', ...folder.split('/'), 'notes.txt'];
    expect(inRefusedFolder(segments)).toBe(true);
    expect(inRefusedFolder(segments.map((segment) => segment.toUpperCase()))).toBe(true);
  });

  it('knows the letters a disk that ignores case reads as these', () => {
    // LATIN SMALL LETTER LONG S and KELVIN SIGN.
    expect(inRefusedFolder(['.\u017Fsh'])).toBe(true);
    expect(isRefusedName('tls.\u212Aey')).toBe(true);
  });

  it('leaves alone names that only look alike', () => {
    expect(inRefusedFolder(['src', '.github', 'ssh', 'config', 'gcloud'])).toBe(false);
    expect(inRefusedFolder(['.config', 'other', 'gcloud'])).toBe(false);
  });
});
