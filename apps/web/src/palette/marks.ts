// A snippet arrives as plain text and the ranges to highlight (`marks`, `[start, end)` in UTF-16 code units of `text`). This
// cuts the text into pieces for the page to draw as text nodes and `<mark>` elements: no HTML string is ever built.
import type { SearchSnippet } from '@torch/shared/search';

export type SnippetPart = { text: string; mark: boolean; start: number };

/** The pieces of the snippet in order. A range that is out of order, overlaps the one before or lies outside the text is dropped. */
export function splitMarks(snippet: SearchSnippet): SnippetPart[] {
  const { text, marks } = snippet;
  const parts: SnippetPart[] = [];
  let at = 0;
  for (const [start, end] of marks) {
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    if (start < at || end <= start || end > text.length) continue;
    if (start > at) parts.push({ text: text.slice(at, start), mark: false, start: at });
    parts.push({ text: text.slice(start, end), mark: true, start });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), mark: false, start: at });
  return parts;
}
