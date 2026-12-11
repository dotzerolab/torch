import { describe, expect, it } from 'vitest';
import { StorageConfigError } from '../../files/config.ts';
import { readHandoffLimits } from './limits.ts';

const GIB = 1024 ** 3;

describe('readHandoffLimits', () => {
  it('defaults to 100 MiB per file and 1 GiB per handoff', () => {
    expect(readHandoffLimits({})).toEqual({ maxFileBytes: 104_857_600, maxTotalBytes: GIB });
    expect(readHandoffLimits({ HANDOFF_MAX_FILE_BYTES: '', HANDOFF_MAX_TOTAL_BYTES: '' })).toEqual({
      maxFileBytes: 104_857_600,
      maxTotalBytes: GIB,
    });
  });

  it('takes valid values, up to 5 GiB', () => {
    expect(
      readHandoffLimits({ HANDOFF_MAX_FILE_BYTES: '5000', HANDOFF_MAX_TOTAL_BYTES: '9000' }),
    ).toEqual({ maxFileBytes: 5000, maxTotalBytes: 9000 });
    expect(
      readHandoffLimits({
        HANDOFF_MAX_FILE_BYTES: '5368709120',
        HANDOFF_MAX_TOTAL_BYTES: '5368709120',
      }),
    ).toEqual({ maxFileBytes: 5_368_709_120, maxTotalBytes: 5_368_709_120 });
  });

  it.each([
    ['HANDOFF_MAX_FILE_BYTES', 'abc'],
    ['HANDOFF_MAX_FILE_BYTES', '0'],
    ['HANDOFF_MAX_FILE_BYTES', '-1'],
    ['HANDOFF_MAX_FILE_BYTES', '1.5'],
    ['HANDOFF_MAX_FILE_BYTES', '1e3'],
    ['HANDOFF_MAX_FILE_BYTES', '5368709121'],
    ['HANDOFF_MAX_TOTAL_BYTES', 'abc'],
    ['HANDOFF_MAX_TOTAL_BYTES', '0'],
    ['HANDOFF_MAX_TOTAL_BYTES', '-5'],
    ['HANDOFF_MAX_TOTAL_BYTES', '5368709121'],
  ])('refuses %s=%s and names the variable', (name, value) => {
    const run = () => readHandoffLimits({ [name]: value });
    expect(run).toThrow(StorageConfigError);
    expect(run).toThrow(name);
  });

  it('refuses a file limit above the total limit, naming both', () => {
    const run = () =>
      readHandoffLimits({ HANDOFF_MAX_FILE_BYTES: '2000', HANDOFF_MAX_TOTAL_BYTES: '1000' });
    expect(run).toThrow(StorageConfigError);
    expect(run).toThrow(/HANDOFF_MAX_FILE_BYTES.*HANDOFF_MAX_TOTAL_BYTES/);
  });

  it('a file limit above the default total with no total set is refused', () => {
    expect(() => readHandoffLimits({ HANDOFF_MAX_FILE_BYTES: String(2 * GIB) })).toThrow(
      StorageConfigError,
    );
  });
});
