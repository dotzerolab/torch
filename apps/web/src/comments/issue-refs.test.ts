import { describe, expect, it } from 'vitest';
import { ISSUE_KEY, splitIssueRefs } from './issue-refs.ts';

const KEYS = new Set(['ENG', 'OPS', 'A1']);
const found = (text: string, keys: ReadonlySet<string> = KEYS) =>
  splitIssueRefs(text, keys)
    ?.filter((part) => part.ref)
    .map((part) => part.text) ?? [];

describe('ISSUE_KEY', () => {
  it('takes a team key, a dash and a number that does not start with zero', () => {
    for (const ok of ['ENG-1', 'A-9', 'ABCDEFG-123456789', 'A1-10'])
      expect(ISSUE_KEY.test(ok)).toBe(true);
    for (const bad of [
      'eng-1',
      'ENG-0',
      'ENG-01',
      'ENG-',
      '1ENG-1',
      'ABCDEFGH-1',
      'ENG-1234567890',
    ])
      expect(ISSUE_KEY.test(bad)).toBe(false);
  });
});

describe('splitIssueRefs', () => {
  it('finds an identifier of a visible team in a sentence', () => {
    expect(found('see ENG-12 and OPS-3.')).toEqual(['ENG-12', 'OPS-3']);
    expect(found('(ENG-12)')).toEqual(['ENG-12']);
    expect(found('ENG-12, ENG-13')).toEqual(['ENG-12', 'ENG-13']);
  });

  it('keeps the text around it', () => {
    expect(splitIssueRefs('a ENG-1 b', KEYS)).toEqual([
      { text: 'a ', ref: false },
      { text: 'ENG-1', ref: true },
      { text: ' b', ref: false },
    ]);
  });

  it('leaves the identifier of a team the reader cannot see as text', () => {
    expect(found('HIDDEN-3 and ENG-1')).toEqual(['ENG-1']);
    expect(splitIssueRefs('HIDDEN-3', KEYS)).toBeNull();
  });

  it('leaves what is not an identifier as text', () => {
    for (const text of [
      'ENG-12abc',
      'XENG-12',
      'ENG-0',
      'ENG-',
      'eng-12',
      'ENG-12-3',
      'pre-ENG-12',
      'ENG_12',
    ])
      expect(found(text), text).toEqual([]);
  });

  it('is null when there is nothing to link, and for an empty set', () => {
    expect(splitIssueRefs('plain words', KEYS)).toBeNull();
    expect(splitIssueRefs('ENG-1', new Set())).toBeNull();
  });
});
