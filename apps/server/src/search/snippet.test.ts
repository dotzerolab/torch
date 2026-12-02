import { describe, expect, it } from 'vitest';
import { parseHeadline } from './snippet.ts';

const OPEN = '\u0002';
const CLOSE = '\u0003';

describe('parseHeadline', () => {
  it('turns the sentinels into mark ranges and removes them from the text', () => {
    expect(parseHeadline(`the ${OPEN}quokka${CLOSE} migration`)).toEqual({
      text: 'the quokka migration',
      marks: [[4, 10]],
    });
  });

  it('keeps several marks in order', () => {
    expect(parseHeadline(`${OPEN}one${CLOSE} and ${OPEN}two${CLOSE}`)).toEqual({
      text: 'one and two',
      marks: [
        [0, 3],
        [8, 11],
      ],
    });
  });

  it('counts offsets in UTF-16 code units, after accents and emoji', () => {
    const { text, marks } = parseHeadline(`é😀 ${OPEN}quokka${CLOSE}`);

    expect(text).toBe('é😀 quokka');
    expect(marks).toEqual([[4, 10]]);
    expect(text.slice(4, 10)).toBe('quokka');
  });

  it('collapses whitespace and trims, moving the marks with the text', () => {
    const { text, marks } = parseHeadline(`  a \n\n  b\t ${OPEN}c${CLOSE}  \n`);

    expect(text).toBe('a b c');
    expect(marks).toEqual([[4, 5]]);
  });

  it('drops a sentinel that has no partner', () => {
    expect(parseHeadline(`stray ${CLOSE} close and ${OPEN}open`)).toEqual({
      text: 'stray close and open',
      marks: [],
    });
    expect(parseHeadline(`${OPEN}a ${OPEN}b${CLOSE} c`)).toEqual({
      text: 'a b c',
      marks: [[0, 3]],
    });
  });

  it('never marks an empty range', () => {
    expect(parseHeadline(`a${OPEN}${CLOSE}b`)).toEqual({ text: 'ab', marks: [] });
  });

  it('leaves markup as plain text', () => {
    const { text, marks } = parseHeadline(`<script>alert(1)</script> ${OPEN}quokka${CLOSE}`);

    expect(text).toBe('<script>alert(1)</script> quokka');
    expect(marks).toEqual([[26, 32]]);
  });

  it('answers an empty text for an empty headline', () => {
    expect(parseHeadline('')).toEqual({ text: '', marks: [] });
  });
});
