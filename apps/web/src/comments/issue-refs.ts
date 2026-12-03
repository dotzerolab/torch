// Plain-text issue identifiers (`ENG-12`) in written text. Nothing about a reference is stored beside the words: whether it
// is drawn as a link is decided when it is read, from the teams the reader can see. `ENG-12` of a team they cannot see
// stays the text it was typed as.

/** A whole identifier: a team key (a capital, then up to six capitals or digits), a dash, a number without a leading zero. */
export const ISSUE_KEY = /^[A-Z][A-Z0-9]{0,6}-[1-9]\d{0,8}$/;

/** An identifier inside a text: not glued to a word or a dash on either side. */
const IN_TEXT = /(?<![\w-])([A-Z][A-Z0-9]{0,6})-[1-9]\d{0,8}(?![\w-])/g;

export type IssueRefPart = { text: string; ref: boolean };

/**
 * `text` cut into plain parts and identifiers whose team key is in `keys` (upper case). Null when there is no identifier
 * to draw, so the caller leaves the text node as it is.
 */
export function splitIssueRefs(text: string, keys: ReadonlySet<string>): IssueRefPart[] | null {
  if (keys.size === 0) return null;
  const parts: IssueRefPart[] = [];
  let last = 0;
  for (const match of text.matchAll(IN_TEXT)) {
    if (!keys.has(match[1] ?? '')) continue;
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: text.slice(last, start), ref: false });
    parts.push({ text: match[0], ref: true });
    last = start + match[0].length;
  }
  if (parts.length === 0) return null;
  if (last < text.length) parts.push({ text: text.slice(last), ref: false });
  return parts;
}
