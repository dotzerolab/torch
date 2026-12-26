// The lines of a report, by code, read when they are asked for. The report says how many lines each code has (`noteCounts`), so
// nothing is read for a code nobody opens: the groups that are open from the start (what blocks, and the fields changed on both
// sides) are read when the report appears, every other group when it is opened. A group holds the pages read so far; `more`
// reads the next one with the cursor the last page gave.
import type { ImportNoteCount, ImportNotesPage, ImportNoteView } from '@torch/shared/import-access';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchImportNotes } from './api.ts';
import { OPEN_CODES } from './note-codes.ts';

export type NoteGroup = {
  code: string;
  notes: ImportNoteView[];
  nextCursor: string | null;
  loadingMore: boolean;
  failed: boolean;
};

export type CodeCount = { visible: number; hidden: number };
const NONE: CodeCount = { visible: 0, hidden: 0 };

export function useNoteGroups(workspaceId: string, runId: string, noteCounts: ImportNoteCount[]) {
  const counts = useMemo(
    () => new Map(noteCounts.map((entry) => [entry.code as string, entry])),
    [noteCounts],
  );
  const countOf = useCallback((code: string): CodeCount => counts.get(code) ?? NONE, [counts]);
  const [groups, setGroups] = useState<Record<string, NoteGroup>>({});
  const alive = useRef(true);
  const asked = useRef(new Set<string>());
  const cursorOf = useRef(new Map<string, string | null>());

  const load = useCallback(
    async (code: string) => {
      if (asked.current.has(code)) return;
      asked.current.add(code);
      let page: ImportNotesPage | null = null;
      try {
        page = await fetchImportNotes(workspaceId, runId, { code });
      } catch {
        page = null;
      }
      if (!alive.current) return;
      const got = page;
      // A group that could not be read is asked for again when it is opened again.
      if (got === null) asked.current.delete(code);
      cursorOf.current.set(code, got?.nextCursor ?? null);
      setGroups((current) => ({
        ...current,
        [code]: {
          code,
          notes: got?.notes ?? [],
          nextCursor: got?.nextCursor ?? null,
          loadingMore: false,
          failed: got === null,
        },
      }));
    },
    [workspaceId, runId],
  );

  // A new report starts with nothing read; the groups that are open from the start are read at once.
  useEffect(() => {
    alive.current = true;
    asked.current.clear();
    cursorOf.current.clear();
    setGroups({});
    for (const code of OPEN_CODES) {
      if ((counts.get(code)?.visible ?? 0) > 0) void load(code);
    }
    return () => {
      alive.current = false;
    };
  }, [counts, load]);

  const more = useCallback(
    async (code: string) => {
      const cursor = cursorOf.current.get(code);
      if (!cursor) return;
      setGroups((current) =>
        current[code] ? { ...current, [code]: { ...current[code], loadingMore: true } } : current,
      );
      let page: ImportNotesPage | null = null;
      try {
        page = await fetchImportNotes(workspaceId, runId, { code, cursor });
      } catch {
        page = null;
      }
      if (!alive.current) return;
      const got = page;
      cursorOf.current.set(code, got ? got.nextCursor : cursor);
      setGroups((current) => {
        const group = current[code];
        if (!group) return current;
        return {
          ...current,
          [code]: got
            ? {
                ...group,
                notes: [...group.notes, ...got.notes],
                nextCursor: got.nextCursor,
                loadingMore: false,
              }
            : { ...group, loadingMore: false, failed: true },
        };
      });
    },
    [workspaceId, runId],
  );

  /** Every line of the report, read to the end: for the file a person downloads. Only codes that have lines are read. */
  const everything = useCallback(async (): Promise<ImportNoteView[]> => {
    const all: ImportNoteView[] = [];
    for (const entry of noteCounts) {
      if (entry.visible === 0) continue;
      let cursor: string | null | undefined;
      let first = true;
      while (first || cursor) {
        first = false;
        const page: ImportNotesPage = await fetchImportNotes(
          workspaceId,
          runId,
          cursor ? { code: entry.code, cursor } : { code: entry.code },
        );
        all.push(...page.notes);
        cursor = page.nextCursor;
      }
    }
    return all;
  }, [workspaceId, runId, noteCounts]);

  return { groups, countOf, load, more, everything };
}
