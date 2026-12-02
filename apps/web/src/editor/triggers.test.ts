import { describe, expect, it } from 'vitest';
import { applyCompletion, detectTrigger } from './triggers.ts';

const at = (text: string, caret = text.length) => detectTrigger(text, caret);

describe('detectTrigger: slash', () => {
  it('opens on a slash at the start of a line, with what follows as the query', () => {
    expect(at('/')).toEqual({ kind: 'slash', query: '', from: 0 });
    expect(at('/che')).toEqual({ kind: 'slash', query: 'che', from: 0 });
    expect(at('first\n/h1')).toEqual({ kind: 'slash', query: 'h1', from: 6 });
  });

  it('opens after spaces at the start of a line, and keeps them', () => {
    expect(at('  /quote')).toEqual({ kind: 'slash', query: 'quote', from: 2 });
  });

  it('never opens for a slash inside a word, an address or a path', () => {
    expect(at('a/b')).toBeNull();
    expect(at('https://x.test/p')).toBeNull();
    expect(at('and/or')).toBeNull();
    expect(at('see /usr')).toBeNull();
  });

  it('ends when the query holds a space', () => {
    expect(at('/che ck')).toBeNull();
    expect(at('/ ')).toBeNull();
  });
});

describe('detectTrigger: mention and issue', () => {
  it('opens at the start of a line and after whitespace or an opening bracket', () => {
    expect(at('@gi')).toEqual({ kind: 'mention', query: 'gi', from: 0 });
    expect(at('hi @gi')).toEqual({ kind: 'mention', query: 'gi', from: 3 });
    expect(at('hi\n@gi')).toEqual({ kind: 'mention', query: 'gi', from: 3 });
    expect(at('(@gi')).toEqual({ kind: 'mention', query: 'gi', from: 1 });
    expect(at('[@gi')).toEqual({ kind: 'mention', query: 'gi', from: 1 });
    expect(at('see #eng')).toEqual({ kind: 'issue', query: 'eng', from: 4 });
    expect(at('a #b')).toEqual({ kind: 'issue', query: 'b', from: 2 });
    expect(at('#')).toEqual({ kind: 'issue', query: '', from: 0 });
  });

  it('does not open inside an address or after a letter', () => {
    expect(at('foo@example.test')).toBeNull();
    expect(at('C#')).toBeNull();
    expect(at('issue#12')).toBeNull();
    expect(at('a##')).toBeNull();
  });

  it('is closed by whitespace in the query', () => {
    expect(at('@gio vanni')).toBeNull();
    expect(at('#eng 12')).toBeNull();
  });

  it('uses the token up to the caret when the caret sits mid-token', () => {
    expect(at('hi @gio and more', 5)).toEqual({ kind: 'mention', query: 'g', from: 3 });
    expect(at('hi @gio and more', 3)).toBeNull();
    expect(at('hi @gio and more', 4)).toEqual({ kind: 'mention', query: '', from: 3 });
  });

  it('opens for a heading marker only while the caret is right after it', () => {
    expect(at('# ')).toBeNull();
    expect(at('## Title')).toBeNull();
  });
});

describe('detectTrigger: code', () => {
  it('does not open inside a fenced block, but does after it', () => {
    expect(at('```\n/che')).toBeNull();
    expect(at('```\n@gi')).toBeNull();
    expect(at('```ts\ncode\n```\n/che')).toEqual({ kind: 'slash', query: 'che', from: 15 });
    expect(at('~~~\n#12')).toBeNull();
  });

  it('does not open on a fence line itself', () => {
    expect(at('```/che')).toBeNull();
  });

  it('does not open inside an inline code span, but does after it', () => {
    expect(at('use `@gi')).toBeNull();
    expect(at('use `@gi` and @gi')).toEqual({ kind: 'mention', query: 'gi', from: 14 });
    expect(at('`/che')).toBeNull();
  });
});

describe('detectTrigger: edges', () => {
  it('is null for an empty text, a caret at the start, and a caret outside the text', () => {
    expect(at('')).toBeNull();
    expect(at('@gi', 0)).toBeNull();
    expect(at('@gi', 99)).toEqual({ kind: 'mention', query: 'gi', from: 0 });
    expect(at('@gi', -3)).toBeNull();
  });

  it('keeps accents and emoji in the query', () => {
    expect(at('@Giò')).toEqual({ kind: 'mention', query: 'Giò', from: 0 });
    expect(at('hi @😀')).toEqual({ kind: 'mention', query: '😀', from: 3 });
  });
});

describe('applyCompletion', () => {
  it('replaces the trigger and its query, and puts the caret after the insert', () => {
    expect(applyCompletion('hi @gi there', { from: 3 }, 6, '@gio ')).toEqual({
      text: 'hi @gio  there',
      caret: 8,
    });
    expect(applyCompletion('/che', { from: 0 }, 4, '- [ ] ')).toEqual({
      text: '- [ ] ',
      caret: 6,
    });
  });

  it('places the caret inside the insert when asked', () => {
    expect(applyCompletion('/code', { from: 0 }, 5, '```\n\n```', 4)).toEqual({
      text: '```\n\n```',
      caret: 4,
    });
  });

  it('keeps what comes before and after untouched', () => {
    expect(applyCompletion('a\n/h1\nb', { from: 2 }, 5, '# ')).toEqual({
      text: 'a\n# \nb',
      caret: 4,
    });
  });
});
