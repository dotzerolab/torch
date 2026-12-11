import { describe, expect, it } from 'vitest';
import { extractMentionHandles } from './mentions.ts';

describe('extractMentionHandles', () => {
  it.each([
    ['hi @ada and @bob', ['ada', 'bob']],
    ['hi @Ada-Lovelace, thanks', ['ada-lovelace']],
    ['@ada.lovelace is read up to the dot: the handle rule has no dot', ['ada']],
    ['end of sentence @bob.', ['bob']],
    ['(@bob) and "@carol"', ['bob', 'carol']],
    ['[@bob](https://example.test/x)', ['bob']],
    ['line one\n@bob on a new line', ['bob']],
    ['@ada @ada @ADA', ['ada']],
    ['at the start @a1_b-2', ['a1_b-2']],
  ])('finds the handles in %j', (text, expected) => {
    expect(extractMentionHandles(text)).toEqual(expected);
  });

  it.each([
    ['mail@example.test'],
    ['mail me at bob@example.test or @@x'],
    ['a code span `@code` is not a mention'],
    ['a double tick ``@code `x` @more`` span'],
    ['```\n@fenced\n```'],
    ['~~~ts\n@tilde\n~~~'],
    ['@'],
    ['@ alone'],
    ['@a'],
    ['@-x'],
    ['@_x'],
    ['user@@host'],
    [''],
  ])('finds nothing in %j', (text) => {
    expect(extractMentionHandles(text)).toEqual([]);
  });

  it('keeps a mention after a closed code span and a closed fence', () => {
    expect(extractMentionHandles('`@no` then @yes\n```\n@no\n```\nand @also')).toEqual([
      'yes',
      'also',
    ]);
  });

  it('treats an unclosed fence as code to the end', () => {
    expect(extractMentionHandles('@yes\n```\n@no')).toEqual(['yes']);
  });

  it('stops at 20 handles', () => {
    const text = Array.from({ length: 21 }, (_, i) => `@user-${i}`).join(' ');
    const found = extractMentionHandles(text);
    expect(found).toHaveLength(20);
    expect(found[0]).toBe('user-0');
    expect(found[19]).toBe('user-19');
  });

  it('cuts a handle at 32 characters like the handle rule', () => {
    expect(extractMentionHandles(`@${'a'.repeat(40)}`)).toEqual(['a'.repeat(32)]);
  });
});
