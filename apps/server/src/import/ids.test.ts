import { randomUUID } from 'node:crypto';
import { IMPORT_KINDS } from '@torch/shared/import-access';
import { describe, expect, it } from 'vitest';
import { importedId } from './ids.ts';

const V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WORKSPACE = '11111111-1111-4111-8111-111111111111';

describe('importedId', () => {
  it('is stable, differs by workspace, by kind and by id, and is a valid version 8 UUID', () => {
    const id = importedId(WORKSPACE, 'issue', 'ext-1');
    expect(importedId(WORKSPACE, 'issue', 'ext-1')).toBe(id);
    expect(id).toMatch(V8);

    const others = [
      importedId(randomUUID(), 'issue', 'ext-1'),
      importedId(WORKSPACE, 'comment', 'ext-1'),
      importedId(WORKSPACE, 'issue', 'ext-2'),
    ];
    for (const other of others) {
      expect(other).toMatch(V8);
      expect(other).not.toBe(id);
    }
    expect(new Set(others).size).toBe(others.length);
  });

  it('keeps the values it gave on the first run, because stored rows carry them', () => {
    expect(importedId(WORKSPACE, 'issue', 'ext-1')).toBe('31e6fe46-375e-8fcc-8d6a-4eb6deb46525');
    expect(importedId(WORKSPACE, 'issue', 'ext-2')).toBe('aaccc0ba-3cfd-88ff-a2ac-928b324bd5b0');
  });

  it('cannot be made to collide by moving a character from one part to the next', () => {
    expect(importedId(WORKSPACE, 'issue', 'a')).not.toBe(importedId(WORKSPACE, 'comment', 'a'));
    expect(importedId(WORKSPACE, 'embedded_file', 'a')).not.toBe(
      importedId(WORKSPACE, 'service_member', 'a'),
    );
    // Same bytes in a different split: the encoding is a list, not a joined string.
    expect(importedId(`${WORKSPACE}`, 'issue', 'x","y')).not.toBe(
      importedId(WORKSPACE, 'issue', 'x'),
    );
  });

  it('gives every kind its own id for the same external id', () => {
    const ids = [...IMPORT_KINDS, 'embedded_file', 'service_member'].map((kind) =>
      importedId(WORKSPACE, kind as 'issue', 'same'),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('refuses a workspace that is not a UUID, an unknown kind and an empty external id', () => {
    expect(() => importedId('nope', 'issue', 'a')).toThrow();
    expect(() => importedId(WORKSPACE, 'nope' as 'issue', 'a')).toThrow();
    expect(() => importedId(WORKSPACE, 'issue', '')).toThrow();
  });
});
