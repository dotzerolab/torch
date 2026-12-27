import { useState } from 'react';
import type { NoteGroup } from './useNoteGroups.ts';

/** How many lines a group shows when it opens, and how many more each "Show more" adds. */
export const LINES_AT_A_TIME = 10;

/**
 * A group shows its first lines and reveals more as asked: first from the page already read, then by reading the next page. The
 * lines are never all in the page at once, so a report of thousands of lines stays one screen of what matters.
 */
export function usePagedLines(group: NoteGroup | undefined, more: (code: string) => Promise<void>) {
  const [shown, setShown] = useState(LINES_AT_A_TIME);
  const notes = group?.notes ?? [];
  const canMore = shown < notes.length || (group?.nextCursor ?? null) !== null;
  async function showMore() {
    if (!group) return;
    if (shown + LINES_AT_A_TIME > notes.length && group.nextCursor !== null) await more(group.code);
    setShown((current) => current + LINES_AT_A_TIME);
  }
  return {
    lines: notes.slice(0, shown),
    canMore,
    showMore,
    loadingMore: group?.loadingMore ?? false,
  };
}
