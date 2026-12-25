// Text that comes from another tool is cleaned before it is looked at: no control characters, no characters that
// reorder what is shown, no broken surrogates, and lengths are counted and cut the way the database counts them (in
// characters, not in UTF-16 units). Pure.
import { createHash } from 'node:crypto';

/** C0 and C1 controls except tab, line feed and carriage return; DEL. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
const CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
/** Embeddings, overrides and isolates: they can make text read differently from how it is stored. */
const BIDI_BLOCKS = /[\u202A-\u202E\u2066-\u2069]/g;
/** Marks that carry direction only, and zero-width characters that hide in a name (not the joiner of an emoji). */
const INVISIBLE = /[\u200B\u200E\u200F\u061C\uFEFF\u2060]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function stripped(value: string): string {
  return value.replace(LONE_SURROGATE, '').replace(CONTROLS, '').replace(BIDI_BLOCKS, '');
}

/** A name or a title: one line, no hidden characters, spaces collapsed and trimmed. Not text gives an empty string. */
export function cleanName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return stripped(value.replace(/[\r\n\t\u2028\u2029]+/g, ' '))
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A body of text: line breaks and tabs stay (a carriage return does not), everything dangerous goes. */
export function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return stripped(value.replace(/\r\n?/g, '\n'));
}

/** Characters as the database counts them (code points). */
export function charLength(value: string): number {
  let n = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) i++;
    n++;
  }
  return n;
}

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * At most `max` characters, cut between whole characters (a joined emoji, a letter with its accent, a flag are one):
 * the text never ends in a half of one. Only the beginning is looked at, so a very long text costs no more than a short one.
 */
export function cutChars(value: string, max: number): { text: string; cut: boolean } {
  if (value.length <= max) return { text: value, cut: false };
  // Find the code unit offset where `max` characters end, plus a margin to see where a whole character ends.
  let units = 0;
  let chars = 0;
  while (units < value.length && chars < max) {
    const code = value.charCodeAt(units);
    units += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
    chars++;
  }
  if (units >= value.length) return { text: value, cut: false };
  const window = value.slice(0, Math.min(value.length, units + 64));
  let used = 0;
  let count = 0;
  for (const part of SEGMENTER.segment(window)) {
    const n = charLength(part.segment);
    if (count + n > max) break;
    count += n;
    used = part.index + part.segment.length;
  }
  return { text: value.slice(0, used), cut: true };
}

/** A fingerprint of a text, for the name of a file made of it. */
export const sha256Hex = (value: string): string =>
  createHash('sha256').update(value).digest('hex');
