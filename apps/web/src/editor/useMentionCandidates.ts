// The people the `@` menu of a team offers, and the handles a text may name in it. They come from the server, never from
// the synced member list: that one holds the whole workspace, and who can be mentioned in a team is decided once, there.
// Read over REST and kept in memory for the page: read on first use, again when the window gets focus, when the connection
// comes back and when a field asks (`refresh`); offline the last list of this visit stays. Nothing is stored on the device.
import type { MentionCandidateDto } from '@torch/shared/mentions';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { ApiError } from '../api.ts';
import { adminApi } from '../settings/admin-api.ts';

type Entry = {
  members: MentionCandidateDto[];
  /** The lower-case handles of `members`. */
  handles: ReadonlySet<string>;
  /** A list was read (or the team turned out to be gone): the menu may draw. */
  ready: boolean;
  /** The last read did not reach the server: what shows is the last list of this visit, or nobody. */
  failed: boolean;
};

const NOBODY: ReadonlySet<string> = new Set();
const EMPTY: Entry = { members: [], handles: NOBODY, ready: false, failed: false };
/** What a field with no team sees: nobody to offer, and nothing to wait for. */
const NO_TEAM: Entry = { members: [], handles: NOBODY, ready: true, failed: false };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const keyOf = (workspaceId: string, teamId: string) => `${workspaceId}:${teamId}`;

// An answer that was asked for before a reset belongs to a list nobody wants any more.
let generation = 0;
const epochs = new Map<string, number>();
const stamp = (key: string) => `${generation}:${epochs.get(key) ?? 0}`;

const emit = () => {
  for (const listener of [...listeners]) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// One read at a time per team: a focus and a mount that land together share the answer.
const reading = new Map<string, Promise<void>>();

/**
 * Forgets what was read: for one team (it was lost, or its people changed), or for everything (sign-out reloads the page,
 * so this is for tests).
 */
export function resetMentionCandidates(workspaceId?: string, teamId?: string): void {
  if (workspaceId !== undefined && teamId !== undefined) {
    const key = keyOf(workspaceId, teamId);
    epochs.set(key, (epochs.get(key) ?? 0) + 1);
    entries.delete(key);
    reading.delete(key);
  } else {
    generation += 1;
    entries.clear();
    reading.clear();
  }
  emit();
}

async function read(workspaceId: string, teamId: string): Promise<void> {
  const key = keyOf(workspaceId, teamId);
  const running = reading.get(key);
  if (running) return running;
  const asked = stamp(key);
  const job = (async () => {
    let next: Entry;
    try {
      const { members } = await adminApi.mentionCandidates(workspaceId, teamId);
      next = {
        members,
        handles: new Set(members.map((member) => member.handle.toLowerCase())),
        ready: true,
        failed: false,
      };
    } catch (failure) {
      if (stamp(key) !== asked) return;
      if (failure instanceof ApiError && failure.status === 404) {
        // The server does not know the team for this person: nobody can be offered in it.
        next = { members: [], handles: NOBODY, ready: true, failed: false };
      } else {
        // No answer, or an error of the server: keep the last list of this visit; with none yet, nobody.
        next = { ...(entries.get(key) ?? EMPTY), ready: true, failed: true };
      }
    } finally {
      if (stamp(key) === asked) reading.delete(key);
    }
    if (stamp(key) !== asked) return;
    entries.set(key, next);
    emit();
  })();
  reading.set(key, job);
  return job;
}

export type MentionCandidates = Entry & {
  /** Reads the list again; the field calls it when it gets the focus. */
  refresh: () => Promise<void>;
};

export function useMentionCandidates(
  workspaceId: string,
  teamId: string | null,
): MentionCandidates {
  const entry = useSyncExternalStore(subscribe, () =>
    teamId === null ? NO_TEAM : (entries.get(keyOf(workspaceId, teamId)) ?? EMPTY),
  );

  useEffect(() => {
    if (teamId === null) return;
    if (!entries.get(keyOf(workspaceId, teamId))?.ready) void read(workspaceId, teamId);
    const again = () => void read(workspaceId, teamId);
    window.addEventListener('focus', again);
    window.addEventListener('online', again);
    return () => {
      window.removeEventListener('focus', again);
      window.removeEventListener('online', again);
    };
  }, [workspaceId, teamId]);

  const refresh = useCallback(
    () => (teamId === null ? Promise.resolve() : read(workspaceId, teamId)),
    [workspaceId, teamId],
  );
  return { ...entry, refresh };
}
