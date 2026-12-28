import { describe, expect, it } from 'vitest';
import {
  foldPathKey,
  HANDOFF_ABSOLUTE_MAX_BYTES,
  HANDOFF_DEFAULT_MAX_FILE_BYTES,
  HANDOFF_DEFAULT_MAX_TOTAL_BYTES,
  handoffFileInitInput,
  MAX_FILES_PER_HANDOFF,
  numberedPath,
  planPackagePaths,
  safeRelativePath,
} from './handoff-file.ts';

describe('safeRelativePath', () => {
  it.each([
    'a.txt',
    'src/lib/x.ts',
    'dir/ü.md',
    'a b/c d.txt',
    '.hidden/x',
    'a.b.c',
    '日本語/ファイル.txt',
  ])('accepts %s', (raw) => {
    expect(safeRelativePath(raw)).toEqual({ ok: true, path: raw.normalize('NFC') });
  });

  it('normalises to NFC', () => {
    expect(safeRelativePath('u\u0308.md')).toEqual({ ok: true, path: '\u00fc.md' });
  });

  const long = (n: number) => 'a'.repeat(n);
  it.each([
    ['../x', 'dot_segment'],
    ['a/../b', 'dot_segment'],
    ['/etc/passwd', 'absolute'],
    ['C:\\x', 'drive'],
    ['C:/x', 'drive'],
    ['c:x', 'drive'],
    ['a\\b', 'backslash'],
    ['a//b', 'empty_segment'],
    ['a/', 'empty_segment'],
    ['', 'empty'],
    ['.', 'dot_segment'],
    ['a/./b', 'dot_segment'],
    ['..', 'dot_segment'],
    ['evil\u202Egnp.exe', 'forbidden_character'],
    ['a\u0000b', 'forbidden_character'],
    ['a\nb', 'forbidden_character'],
    ['a\u007fb', 'forbidden_character'],
    ['a\u0085b', 'forbidden_character'],
    ['a\u200Bb', 'forbidden_character'],
    ['a\u2066b', 'forbidden_character'],
    ['a\uFEFFb', 'forbidden_character'],
    [long(201), 'segment_too_long'],
    [`${long(100)}/${long(201)}`, 'segment_too_long'],
    [Array.from({ length: 21 }, () => 'd').join('/'), 'too_deep'],
    [Array.from({ length: 6 }, () => long(100)).join('/'), 'too_long'],
  ])('refuses %j (%s)', (raw, reason) => {
    expect(safeRelativePath(raw)).toEqual({ ok: false, reason });
  });

  it('accepts the exact limits: 20 deep, a 200-char segment, 500 chars', () => {
    expect(safeRelativePath(Array.from({ length: 20 }, () => 'd').join('/')).ok).toBe(true);
    expect(safeRelativePath(long(200)).ok).toBe(true);
    const five = Array.from({ length: 5 }, () => long(99)).join('/');
    expect(five.length).toBe(499);
    expect(safeRelativePath(`${five}b`).ok).toBe(true);
    expect(safeRelativePath(`${five}bc`).ok).toBe(false);
  });
});

describe('foldPathKey', () => {
  it('folds case and normalisation', () => {
    expect(foldPathKey('A/b.TXT')).toBe(foldPathKey('a/B.txt'));
    expect(foldPathKey('\u00fc.md')).toBe(foldPathKey('u\u0308.md'));
    expect(foldPathKey('a/b')).not.toBe(foldPathKey('a/c'));
  });
});

describe('planPackagePaths', () => {
  const plan = (paths: string[], reserved?: string[]) => {
    const { planned, skipped } = planPackagePaths(
      paths.map((path) => ({ path })),
      reserved ? { reserved } : undefined,
    );
    return { targets: planned.map((one) => [one.path, one.target]), skipped };
  };

  it('a safe path is its own target', () => {
    expect(plan(['a.txt', 'src/b.ts'])).toEqual({
      targets: [
        ['a.txt', 'a.txt'],
        ['src/b.ts', 'src/b.ts'],
      ],
      skipped: [],
    });
  });

  it('a path with ../, an absolute path and a drive prefix are skipped', () => {
    expect(plan(['../x', 'a/../../y', '/etc/passwd', 'C:\\x', 'c:/x', 'a\\b', 'ok'])).toEqual({
      targets: [['ok', 'ok']],
      skipped: ['../x', 'a/../../y', '/etc/passwd', 'C:\\x', 'c:/x', 'a\\b'],
    });
  });

  it('two names that differ only by case get a numbered name that no file has', () => {
    const { targets } = plan(['d/notes.txt', 'd/NOTES.txt', 'd/notes (2).txt']);
    expect(targets.map(([, target]) => target)).toEqual([
      'd/notes.txt',
      'd/NOTES (3).txt',
      'd/notes (2).txt',
    ]);
  });

  it('a reserved name is not taken by a file, however it is written', () => {
    expect(plan(['Handoff.MD', 'sub/handoff.md'], ['handoff.md']).targets).toEqual([
      ['Handoff.MD', 'Handoff (2).MD'],
      ['sub/handoff.md', 'sub/handoff.md'],
    ]);
  });

  it('hands back the file it was given', () => {
    const file = { path: 'a', url: 'u' };
    expect(planPackagePaths([file]).planned[0]?.file).toBe(file);
  });

  it('numbers before the extension, and after a leading dot', () => {
    expect(numberedPath('a/b.tar.gz', 2)).toBe('a/b.tar (2).gz');
    expect(numberedPath('.env', 2)).toBe('.env (2)');
  });
});

describe('limits and init input', () => {
  it('has the documented limits', () => {
    expect(MAX_FILES_PER_HANDOFF).toBe(1000);
    expect(HANDOFF_DEFAULT_MAX_FILE_BYTES).toBe(104_857_600);
    expect(HANDOFF_DEFAULT_MAX_TOTAL_BYTES).toBe(1_073_741_824);
    expect(HANDOFF_ABSOLUTE_MAX_BYTES).toBe(5_368_709_120);
  });

  it('accepts a valid init and a hint', () => {
    expect(handoffFileInitInput.safeParse({ path: 'a.txt', size: 1 }).success).toBe(true);
    expect(
      handoffFileInitInput.safeParse({ path: 'a.txt', size: 5, contentTypeHint: 'text/html' })
        .success,
    ).toBe(true);
  });

  it('refuses a size of 5 GiB + 1, zero, a fraction, and an unknown key', () => {
    expect(
      handoffFileInitInput.safeParse({ path: 'a', size: HANDOFF_ABSOLUTE_MAX_BYTES }).success,
    ).toBe(true);
    expect(
      handoffFileInitInput.safeParse({ path: 'a', size: HANDOFF_ABSOLUTE_MAX_BYTES + 1 }).success,
    ).toBe(false);
    expect(handoffFileInitInput.safeParse({ path: 'a', size: 0 }).success).toBe(false);
    expect(handoffFileInitInput.safeParse({ path: 'a', size: 1.5 }).success).toBe(false);
    expect(handoffFileInitInput.safeParse({ path: 'a', size: 1, extra: 1 }).success).toBe(false);
    expect(handoffFileInitInput.safeParse({ path: '', size: 1 }).success).toBe(false);
    expect(handoffFileInitInput.safeParse({ path: 'a'.repeat(1001), size: 1 }).success).toBe(false);
  });
});
