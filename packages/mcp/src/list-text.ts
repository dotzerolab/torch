// The one rule for long texts in lists: an answer that holds many objects shows the start of each long text and says
// which tool gives it whole. Without it one page of descriptions can weigh megabytes. The tools that read one object
// (`issue_get`, `project_get`, `handoff_get`) never cut.

/** The most characters of a description, summary or body that an item of a list shows before the mark. */
export const LIST_TEXT_MAX = 200;

export type WholeTextTool = 'issue_get' | 'project_get' | 'handoff_get';

export function listText(text: string, whole: WholeTextTool): string {
  if (text.length <= LIST_TEXT_MAX) return text;
  let start = text.slice(0, LIST_TEXT_MAX);
  // A character written as two halves stays whole or stays out.
  const last = start.charCodeAt(start.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) start = start.slice(0, -1);
  return `${start}… [cut: ${whole} has the whole text]`;
}
