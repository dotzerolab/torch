// The snippet of a hit that matched in the description. The database marks the matched words with two control
// characters (`SNIPPET_OPEN`, `SNIPPET_CLOSE`) that it strips from the source first; this turns the marked text into data:
// plain text and the ranges to highlight. No HTML string ever crosses the API, so a description full of markup stays text.
import type { SearchSnippet } from '@torch/shared/search';

export const SNIPPET_OPEN = '\u0002';
export const SNIPPET_CLOSE = '\u0003';

/**
 * `{ text, marks }` from the headline the database produced. Whitespace runs become one space and the ends are trimmed
 * (a snippet is one line); `marks` are `[start, end)` in UTF-16 code units of `text`. A sentinel without its partner
 * (the text held one the database did not strip) is dropped and marks nothing.
 */
export function parseHeadline(raw: string): SearchSnippet {
  let text = '';
  const marks: [number, number][] = [];
  let open: number | null = null;
  for (const char of raw) {
    if (char === SNIPPET_OPEN) {
      if (open === null) open = text.length;
    } else if (char === SNIPPET_CLOSE) {
      if (open !== null) {
        marks.push([open, text.length]);
        open = null;
      }
    } else if (/\s/u.test(char)) {
      if (text.length > 0 && !text.endsWith(' ')) text += ' ';
    } else {
      text += char;
    }
  }
  if (text.endsWith(' ')) text = text.slice(0, -1);
  const kept: [number, number][] = [];
  for (const [start, end] of marks) {
    const clamped = Math.min(end, text.length);
    if (clamped > start) kept.push([start, clamped]);
  }
  return { text, marks: kept };
}
