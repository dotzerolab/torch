import { describe, expect, it } from 'vitest';
import { isPerson } from './members.ts';

describe('isPerson', () => {
  it('is true for a person and false for a service account', () => {
    expect(isPerson({ kind: 'person' })).toBe(true);
    expect(isPerson({ kind: 'service' })).toBe(false);
  });

  it('treats a row with no kind as a person: a row written before the column existed was always one', () => {
    expect(isPerson({} as { kind: 'person' })).toBe(true);
  });
});
