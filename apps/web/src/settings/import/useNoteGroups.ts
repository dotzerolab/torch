// The lines of a report, by code. The report holds no count per code, so each code is asked once (a few at a time) and a code
// with no line shows no group. A group holds its first page; `more` reads the next one with the cursor the last page gave.
import type { ImportNotesPage, ImportNoteView } from '@torch/shared/import-access';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchImportNotes } from './api.ts';
import { NOTE_CODES_TO_ASK } from './note-codes.ts';

export type NoteGroup = {
  code: string;
  notes: ImportNoteView[];
  /** Lines of this code about something this reader cannot see: a number, nothing else. */
  hidden: number;
  nextCursor: string | null;
  loadingMore: boolean;
  failed: boolean;
};

const AT_A_TIME = 6;

export function useNoteGroups(workspaceId: string, runId: string) {
  const [groups, setGroups] = useState<Record<string, NoteGroup>>({});
  const [ready, setReady] = useState(false);
  const alive = useRef(true);
  const cursorOf = useRef(new Map<string, string | null>());

  useEffect(() => {
    alive.current = true;
    setGroups({});
    setReady(false);
    cursorOf.current.clear();
    const queue = [...NOTE_CODES_TO_ASK];
    const lane = async () => {
      for (let code = queue.shift(); code !== undefined; code = queue.shift()) {
        let page: ImportNotesPage | null = null;
        try {
          page = await fetchImportNotes(workspaceId, runId, { code });
        } catch {
          page = null;
        }
        if (!alive.current) return;
        const got = page;
        cursorOf.current.set(code, got?.nextCursor ?? null);
        setGroups((current) => ({
          ...current,
          [code]: {
            code,
            notes: got?.notes ?? [],
            hidden: got?.hidden ?? 0,
            nextCursor: got?.nextCursor ?? null,
            loadingMore: false,
            failed: got === null,
          },
        }));
      }
    };
    void Promise.all(Array.from({ length: AT_A_TIME }, lane)).then(() => {
      if (alive.current) setReady(true);
    });
    return () => {
      alive.current = false;
    };
  }, [workspaceId, runId]);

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
                hidden: group.hidden + got.hidden,
                nextCursor: got.nextCursor,
                loadingMore: false,
              }
            : { ...group, loadingMore: false, failed: true },
        };
      });
    },
    [workspaceId, runId],
  );

  /** Every line of the report, read to the end: for the file a person downloads. */
  const everything = useCallback(async (): Promise<ImportNoteView[]> => {
    const all: ImportNoteView[] = [];
    for (const code of NOTE_CODES_TO_ASK) {
      let cursor: string | null | undefined;
      let first = true;
      while (first || cursor) {
        first = false;
        const page: ImportNotesPage = await fetchImportNotes(
          workspaceId,
          runId,
          cursor ? { code, cursor } : { code },
        );
        all.push(...page.notes);
        cursor = page.nextCursor;
      }
    }
    return all;
  }, [workspaceId, runId]);

  return { groups, ready, more, everything };
}
