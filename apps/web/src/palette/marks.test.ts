import { describe, expect, it } from 'vitest';
import { splitMarks } from './marks.ts';

describe('splitMarks', () => {
  it('cuts the text at the ranges', () => {
    expect(splitMarks({ text: 'the quokka migration', marks: [[4, 10]] })).toEqual([
      { text: 'the ', mark: false, start: 0 },
      { text: 'quokka', mark: true, start: 4 },
      { text: ' migration', mark: false, start: 10 },
    ]);
  });

  it('reads the offsets in UTF-16 units, after an accent and an emoji', () => {
    const parts = splitMarks({ text: 'é😀 quokka', marks: [[4, 10]] });

    expect(parts.map((part) => part.text)).toEqual(['é😀 ', 'quokka']);
    expect(parts.filter((part) => part.mark).map((part) => part.text)).toEqual(['quokka']);
  });

  it('is one plain piece without marks, and empty for an empty text', () => {
    expect(splitMarks({ text: 'plain', marks: [] })).toEqual([
      { text: 'plain', mark: false, start: 0 },
    ]);
    expect(splitMarks({ text: '', marks: [] })).toEqual([]);
  });

  it('drops a range that is out of order, overlapping, empty or outside the text', () => {
    const parts = splitMarks({
      text: 'abcdef',
      marks: [
        [2, 4],
        [1, 3],
        [3, 5],
        [4, 4],
        [5, 99],
        [4, 6],
      ],
    });

    expect(parts.filter((part) => part.mark).map((part) => part.text)).toEqual(['cd', 'ef']);
    expect(parts.map((part) => part.text).join('')).toBe('abcdef');
  });
});
