import { describe, expect, it } from 'vitest';
import { importedFileKeyOf, UPLOAD_PREFIX } from './keys.ts';

describe('importedFileKeyOf', () => {
  it('is one key per row, under the workspace, outside the prefix the bucket expires', () => {
    const key = importedFileKeyOf(
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    );
    expect(key).toBe(
      'workspaces/11111111-1111-4111-8111-111111111111/imported/22222222-2222-4222-8222-222222222222',
    );
    expect(key.startsWith(UPLOAD_PREFIX)).toBe(false);
  });
});
