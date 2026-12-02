import { describe, expect, it } from 'vitest';
import { searchTerms } from './terms.ts';

describe('searchTerms', () => {
  it('keeps only letters and digits in the tsquery, so no operator reaches it', () => {
    const t = searchTerms("foo & bar | !baz:* (x) 'quote' \\ %");

    expect(t.tsquery).toBe('foo:* & bar:* & baz:* & x:* & quote:*');
    expect(t.like).toContain('\\\\'); // the backslash is escaped
    expect(t.like).toContain('\\%'); // and so is the percent sign
  });

  it('escapes backslash, percent and underscore for LIKE, and has no tsquery when no word is left', () => {
    const t = searchTerms('%_\\');

    expect(t.tsquery).toBeNull();
    expect(t.like).toBe('\\%\\_\\\\');
  });

  it('leaves no NUL or other control character anywhere', () => {
    const t = searchTerms('a\u0000b\u0002c\u0003d\u007f\u0085');

    for (const value of Object.values(t)) {
      expect(String(value ?? '')).not.toMatch(/\p{Cc}/u);
    }
    expect(t.tsquery).toBe('abcd:*');
    expect(t.like).toBe('abcd');
  });

  it('turns a tab or a newline into a word break', () => {
    expect(searchTerms('foo\tbar\nbaz').tsquery).toBe('foo:* & bar:* & baz:*');
  });

  it('keeps at most eight terms', () => {
    const t = searchTerms('a1 b2 c3 d4 e5 f6 g7 h8 i9');

    expect(t.tsquery?.split(' & ')).toHaveLength(8);
    expect(t.tsquery).not.toContain('i9');
  });

  it('cuts a term at 64 characters', () => {
    const t = searchTerms('x'.repeat(90));

    expect(t.tsquery).toBe(`${'x'.repeat(64)}:*`);
  });

  it('lower-cases terms', () => {
    expect(searchTerms('ZebraFish').tsquery).toBe('zebrafish:*');
  });

  it('reads KEY-n as an identifier and still searches its words', () => {
    const t = searchTerms('eng-12');

    expect(t.identifier).toEqual({ key: 'ENG', number: 12 });
    expect(t.tsquery).toBe('eng:* & 12:*');
    expect(searchTerms('Ops-7').identifier).toEqual({ key: 'OPS', number: 7 });
  });

  it('does not read other text as an identifier', () => {
    const tenDigits = '7'.repeat(10);
    for (const q of ['eng 12', 'eng-', '-12', 'toolongkey-1', `eng-${tenDigits}`, 'e-n-g-1']) {
      expect(searchTerms(q).identifier, q).toBeNull();
    }
  });

  it('reads an all-digit query as a number', () => {
    expect(searchTerms('12').digits).toBe(12);
    expect(searchTerms('12 3').digits).toBeNull();
    expect(searchTerms('12a').digits).toBeNull();
    expect(searchTerms('1234567890').digits).toBeNull();
    expect(searchTerms('zebra').digits).toBeNull();
  });

  it('has no tsquery and no typo for emoji only', () => {
    const t = searchTerms('😀😀😀😀😀');

    expect(t.tsquery).toBeNull();
    expect(t.typo).toBeNull();
    expect(t.digits).toBeNull();
    expect(t.identifier).toBeNull();
  });

  it('keeps an accented letter, composed or not', () => {
    expect(searchTerms('perché').tsquery).toBe('perché:*');
    expect(searchTerms('perché').tsquery).toBe('perché:*');
  });

  it('folds compatibility forms (NFKC)', () => {
    expect(searchTerms('ﬁx').tsquery).toBe('fix:*');
    expect(searchTerms('１２').digits).toBe(12);
  });

  it('gives no substring match under three characters and no typo match under four letters', () => {
    const t = searchTerms('ab');

    expect(t.like).toBeNull();
    expect(t.typo).toBeNull();
    expect(searchTerms('abc').like).toBe('abc');
    expect(searchTerms('abc').typo).toBeNull();
    expect(searchTerms('zebrafich').typo).toBe('zebrafich');
    expect(searchTerms('abcd').typo).toBe('abcd');
  });

  it('collapses whitespace in the cleaned text', () => {
    const t = searchTerms('  zebra    fish ');

    expect(t.like).toBe('zebra fish');
    expect(t.typo).toBe('zebra fish');
  });

  it('answers all null for text with nothing in it', () => {
    expect(searchTerms('')).toEqual({
      tsquery: null,
      like: null,
      identifier: null,
      digits: null,
      typo: null,
    });
    expect(searchTerms('\u0000\u0000').tsquery).toBeNull();
  });
});
