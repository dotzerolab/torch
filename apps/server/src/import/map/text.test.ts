import { describe, expect, it } from 'vitest';
import { charLength, cleanName, cleanText, cutChars } from './text.ts';

describe('cleanName', () => {
  it('removes control and bidirectional characters and keeps one line', () => {
    expect(cleanName('Mal\u202Eory\u0000 \u0007Ross')).toBe('Malory Ross');
    expect(cleanName('a\u2066b\u2069c\u200Ed\u200Fe\u061Cf')).toBe('abcdef');
    expect(cleanName('line one\nline\ttwo\r\n')).toBe('line one line two');
    expect(cleanName('  many   spaces  ')).toBe('many spaces');
    expect(cleanName('zero\u200Bwidth\uFEFF')).toBe('zerowidth');
  });
  it('keeps joiners inside emoji and plain non-Latin text', () => {
    expect(cleanName('👨‍👩‍👧 family')).toBe('👨‍👩‍👧 family');
    expect(cleanName('日本語 עברית')).toBe('日本語 עברית');
  });
  it('removes lone surrogates', () => {
    expect(cleanName('a\ud800b\udc00c')).toBe('abc');
  });
  it('turns what is not text into an empty string', () => {
    expect(cleanName(null)).toBe('');
    expect(cleanName(12)).toBe('');
  });
});

describe('cleanText', () => {
  it('removes NUL, other control characters, bidi overrides and lone surrogates, and keeps line breaks and tabs', () => {
    expect(cleanText('a\u0000b\u0007c\u202Ed\u2067e\ud800f')).toBe('abcdef');
    expect(cleanText('one\r\ntwo\n\tthree')).toBe('one\ntwo\n\tthree');
  });
  it('does not touch ordinary markdown', () => {
    const md = '# Title\n\n- a\n- b\n\n```ts\nconst x = 1;\n```\n';
    expect(cleanText(md)).toBe(md);
  });
});

describe('charLength and cutChars', () => {
  it('counts characters the way the database does, not UTF-16 units', () => {
    expect(charLength('😀😀')).toBe(2);
    expect('😀😀'.length).toBe(4);
  });
  it('does not cut text that fits', () => {
    expect(cutChars('hello', 5)).toEqual({ text: 'hello', cut: false });
  });
  it('cuts on whole characters: no broken emoji, no lone surrogate', () => {
    const cut = cutChars('a😀b😀c', 2);
    expect(cut).toEqual({ text: 'a😀', cut: true });
    expect(charLength(cut.text)).toBeLessThanOrEqual(2);
  });
  it('does not leave half of a joined emoji', () => {
    const family = '👨‍👩‍👧';
    const cut = cutChars(`ab${family}`, 4);
    expect(cut.text).toBe('ab');
    expect(cut.cut).toBe(true);
    expect(cutChars(`ab${family}`, 8).text).toBe(`ab${family}`);
  });
  it('is fast on long text', () => {
    const started = performance.now();
    const cut = cutChars('x'.repeat(2_000_000), 255);
    expect(cut.text).toHaveLength(255);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
