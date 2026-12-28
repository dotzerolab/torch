// The one rule for long texts in lists: an answer that holds many objects shares a total among its long texts, and says
// which tool gives a cut one whole. Without it one page of descriptions can weigh megabytes; a fixed short length would
// send a client to read the few items of a short list one by one. The tools that read one object (`issue_get`,
// `project_get`, `handoff_get`) never cut. The mark is also what keeps a cut text from being written back: the tools
// that store a text refuse one that holds it (`CUT_MARK`).

/** The characters the long texts of one list answer share. */
export const LIST_TEXT_TOTAL = 100_000;
/** The least a text of a list shows, however many the answer holds. */
export const LIST_TEXT_MIN = 200;

export type WholeTextTool = 'issue_get' | 'project_get' | 'handoff_get';
const WHOLE_TEXT_TOOLS: readonly WholeTextTool[] = ['issue_get', 'project_get', 'handoff_get'];

const mark = (whole: string) => `… [cut: ${whole} has the whole text]`;
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const [before, after] = mark('\0').split('\0') as [string, string];

/** Finds the mark in a text; its first group is the tool the mark names. */
export const CUT_MARK = new RegExp(
  `${literal(before)}(${WHOLE_TEXT_TOOLS.join('|')})${literal(after)}`,
);

/** How many characters each long text of one answer may show: `texts` are all of them, the empty ones take nothing. */
export function listShare(texts: readonly string[]): number {
  const held = texts.filter((text) => text !== '').length;
  return Math.max(LIST_TEXT_MIN, Math.floor(LIST_TEXT_TOTAL / Math.max(1, held)));
}

export function listText(text: string, share: number, whole: WholeTextTool): string {
  if (text.length <= share) return text;
  let start = text.slice(0, share);
  // A character written as two halves stays whole or stays out.
  const last = start.charCodeAt(start.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) start = start.slice(0, -1);
  return `${start}${mark(whole)}`;
}
