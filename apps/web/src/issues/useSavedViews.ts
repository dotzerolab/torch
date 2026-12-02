// The saved views of a team, for the sidebar and for the screen of a view. They are read over REST and kept in memory for
// the page: read again when a screen mounts, when the window gets focus, when the connection comes back and after each
// write of ours; offline the last list of this visit stays. Nothing is stored on the device.
import type { SavedViewDto, SavedViewInput, SavedViewUpdateInput } from '@torch/shared/views';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { ApiError } from '../api.ts';
import { adminApi } from '../settings/admin-api.ts';

type Entry = {
  views: SavedViewDto[];
  /** A list was read (or the team turned out to be gone): the screens may draw. */
  ready: boolean;
  /** The last read did not reach the server: what shows is the last list of this visit. */
  failed: boolean;
  /** The server does not know the team for this person (404). */
  teamGone: boolean;
};

const EMPTY: Entry = { views: [], ready: false, failed: false, teamGone: false };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const keyOf = (workspaceId: string, teamId: string) => `${workspaceId}:${teamId}`;

const emit = () => {
  for (const listener of [...listeners]) listener();
};
const set = (key: string, next: Entry) => {
  entries.set(key, next);
  emit();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** For tests: forget everything read so far. */
export function resetSavedViews(): void {
  entries.clear();
  emit();
}

// One read at a time per team: a focus and a mount that land together share the answer.
const reading = new Map<string, Promise<void>>();

async function read(workspaceId: string, teamId: string): Promise<void> {
  const key = keyOf(workspaceId, teamId);
  const running = reading.get(key);
  if (running) return running;
  const job = (async () => {
    try {
      const { views } = await adminApi.views(workspaceId, teamId);
      set(key, { views, ready: true, failed: false, teamGone: false });
    } catch (failure) {
      const previous = entries.get(key) ?? EMPTY;
      if (failure instanceof ApiError && failure.status === 404) {
        set(key, { views: [], ready: true, failed: false, teamGone: true });
      } else {
        // No answer (or an error of the server): keep the last list of this visit; there is none yet, so it is empty.
        set(key, { ...previous, ready: true, failed: true });
      }
    } finally {
      reading.delete(key);
    }
  })();
  reading.set(key, job);
  return job;
}

export type SavedViews = Entry & {
  create: (input: Omit<SavedViewInput, 'teamId'>) => Promise<SavedViewDto>;
  update: (viewId: string, patch: SavedViewUpdateInput) => Promise<SavedViewDto>;
  remove: (viewId: string) => Promise<void>;
};

export function useSavedViews(workspaceId: string, teamId: string): SavedViews {
  const key = keyOf(workspaceId, teamId);
  const entry = useSyncExternalStore(subscribe, () => entries.get(key) ?? EMPTY);

  useEffect(() => {
    void read(workspaceId, teamId);
    const again = () => void read(workspaceId, teamId);
    window.addEventListener('focus', again);
    window.addEventListener('online', again);
    return () => {
      window.removeEventListener('focus', again);
      window.removeEventListener('online', again);
    };
  }, [workspaceId, teamId]);

  const create = useCallback(
    async (input: Omit<SavedViewInput, 'teamId'>) => {
      const { view } = await adminApi.createView(workspaceId, { ...input, teamId });
      await read(workspaceId, teamId);
      return view;
    },
    [workspaceId, teamId],
  );
  const update = useCallback(
    async (viewId: string, patch: SavedViewUpdateInput) => {
      const { view } = await adminApi.updateView(workspaceId, viewId, patch);
      await read(workspaceId, teamId);
      return view;
    },
    [workspaceId, teamId],
  );
  const remove = useCallback(
    async (viewId: string) => {
      await adminApi.deleteView(workspaceId, viewId);
      await read(workspaceId, teamId);
    },
    [workspaceId, teamId],
  );
  return { ...entry, create, update, remove };
}
