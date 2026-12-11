// What the mention menu reads: the people a team can see, answered by the server so that "who can see the team" is decided
// in one place. Handles are plain text in a description or a comment; nothing about a mention is stored beside the text.
// No Node imports: this file reaches the browser bundle.

/** One person who can be mentioned in a team. Never an email, a role or a time zone. */
export type MentionCandidateDto = {
  id: string;
  name: string;
  handle: string;
};

export type MentionCandidatesDto = { members: MentionCandidateDto[] };

/** The most handles one text can mention: a longer list is cut, so a text cannot notify the whole workspace. */
export const MAX_MENTIONS = 20;

/** Removes fenced blocks (``` or ~~~, an unclosed one runs to the end) and inline code spans. */
function withoutCode(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null) {
      if (marker) fence = marker[0] ?? null;
      else kept.push(line);
    } else if (marker?.[0] === fence) {
      fence = null;
    }
  }
  return kept.join('\n').replace(/(`+)[\s\S]*?\1/g, ' ');
}

/**
 * The handles a text mentions, lower-cased, in order of appearance, without repeats, at most `MAX_MENTIONS`. A mention is
 * `@handle` where the handle follows the profile rule (`[a-z0-9][a-z0-9_-]{1,31}`, so a dot ends it) and the `@` does
 * not follow a letter, digit, `_`, `-`, `.` or another `@`: an address like `a@example.test` is not a mention. Text in a
 * code span or a fenced block is not read. Who a handle belongs to, and whether they may be notified, is the caller's.
 */
export function extractMentionHandles(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const pattern = /(^|[^a-z0-9_.@-])@([a-z0-9][a-z0-9_-]{1,31})/gi;
  for (const match of withoutCode(text).matchAll(pattern)) {
    const handle = (match[2] ?? '').toLowerCase();
    if (seen.has(handle)) continue;
    seen.add(handle);
    found.push(handle);
    if (found.length === MAX_MENTIONS) break;
  }
  return found;
}
