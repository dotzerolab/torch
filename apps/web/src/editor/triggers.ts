// Where a menu opens in the text of the editor, and what accepting an entry does to the text. Pure functions of the
// text and the caret, so they are tested without a browser: the component only asks and applies.

export type TriggerKind = 'slash' | 'mention' | 'issue';
export type Trigger = { kind: TriggerKind; query: string; from: number };

const WHITESPACE = /\s/;
const OPENING_BRACKETS = '([{';
/** A line that opens or closes a fenced block: up to three spaces, then three backticks or three tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** True when `lineStart` (the start of a line) lies inside a fenced block that began on an earlier line. */
function insideFence(text: string, lineStart: number): boolean {
  let open: string | null = null;
  for (const line of text.slice(0, lineStart).split('\n')) {
    const fence = FENCE.exec(line)?.[1];
    if (!fence) continue;
    if (open === null) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length) open = null;
  }
  return open !== null;
}

/**
 * The menu the caret is in, or null. `/` opens only at the start of a line (after spaces); `@` and `#` open at the start
 * of a line or after whitespace or an opening bracket, never after a letter (`foo@example.test`, `C#`). Nothing opens
 * inside a fenced block, on a fence line or inside an inline code span, and a query never holds whitespace. One look at
 * the token the caret is in: the text after the caret does not matter.
 */
export function detectTrigger(text: string, caret: number): Trigger | null {
  const end = Math.min(Math.max(caret, 0), text.length);
  const lineStart = text.lastIndexOf('\n', end - 1) + 1;
  let start = end;
  while (start > lineStart && !WHITESPACE.test(text[start - 1] ?? '')) start--;
  const token = text.slice(start, end);
  if (token === '') return null;

  const line = text.slice(lineStart, end);
  if (FENCE.test(line) || insideFence(text, lineStart)) return null;

  if (token.startsWith('/')) {
    if (text.slice(lineStart, start).trim() !== '') return null;
    if ((text.slice(lineStart, start).match(/`/g) ?? []).length % 2 === 1) return null;
    return { kind: 'slash', query: token.slice(1), from: start };
  }

  const marker = Math.max(token.lastIndexOf('@'), token.lastIndexOf('#'));
  if (marker < 0) return null;
  const from = start + marker;
  if (from > lineStart) {
    const before = text[from - 1] ?? '';
    if (!WHITESPACE.test(before) && !OPENING_BRACKETS.includes(before)) return null;
  }
  // An odd number of backticks before the marker on this line means an inline code span is open.
  if ((text.slice(lineStart, from).match(/`/g) ?? []).length % 2 === 1) return null;
  return {
    kind: token[marker] === '@' ? 'mention' : 'issue',
    query: text.slice(from + 1, end),
    from,
  };
}

/**
 * The text with the trigger and its query (`from` up to `caret`) replaced by `insert`, and the caret after the insert,
 * or `caretAt` characters into it when the insert wants the caret inside (an empty code block, the brackets of a link).
 */
export function applyCompletion(
  text: string,
  trigger: { from: number },
  caret: number,
  insert: string,
  caretAt?: number,
): { text: string; caret: number } {
  return {
    text: text.slice(0, trigger.from) + insert + text.slice(caret),
    caret: trigger.from + (caretAt ?? insert.length),
  };
}
