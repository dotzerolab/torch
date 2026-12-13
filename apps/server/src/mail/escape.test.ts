import { describe, expect, it } from 'vitest';
import { escapeHtml, singleLine } from './escape.ts';

describe('escapeHtml', () => {
  it('escapes the five characters that can open a tag or leave an attribute', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });

  it('leaves plain text alone', () => {
    expect(escapeHtml('Plain text, 100% fine.')).toBe('Plain text, 100% fine.');
  });
});

describe('singleLine', () => {
  it('turns every run of whitespace into one space and trims', () => {
    expect(singleLine('  a \t b\r\nc\n\n d  ')).toBe('a b c d');
  });

  it('removes line and paragraph separators, controls and bidirectional overrides', () => {
    const odd = [
      'a\u2028b',
      'c\u0000d',
      'e\u0085f',
      'g\u202eh',
      'i\u2066j',
      'k\u007fl',
      'm\u001bn',
      'o\u200bp',
      'q\ufeffr',
    ];
    expect(singleLine(odd.join(' '))).toBe('a b c d e f g h i j k l m n o p q r');
    for (const text of odd) expect(singleLine(text)).toMatch(/^[a-z] [a-z]$/);
  });

  it('keeps a header-looking text on one line', () => {
    expect(singleLine('Hello\r\nBcc: x@example.test')).toBe('Hello Bcc: x@example.test');
  });
});
