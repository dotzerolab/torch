// How many issues wait in the triage queue of each team the person can act on. The sidebar shows the number beside the
// queue. It is a read of the server, not a shape: it is read when the sidebar opens, when the window gets focus, once a
// minute, and whenever an action on the queue says it changed.
import { useContext, useEffect, useMemo, useState } from 'react';
import { ShellContext } from '../shell/ShellContext.ts';
import { fetchTriageCounts } from './triage-api.ts';

export type TriageCount = { teamId: string; count: number };
export type TriageCounts = { counts: TriageCount[] };

const NONE: TriageCounts = { counts: [] };
const EVERY_MINUTE = 60_000;

const listeners = new Set<() => void>();

/** Tells every sidebar that the queue changed (an issue was accepted, declined or marked as a duplicate). */
export function refreshTriageCounts(): void {
  for (const listener of listeners) listener();
}

/** The counts of the triage queues, one per team that has one. Empty until the queue is read, and for a guest. */
export function useTriageCounts(): TriageCounts {
  const shell = useContext(ShellContext);
  const workspaceId = shell?.workspace.id;
  // A guest works no queue, and a workspace where no team has triage on has nothing to count.
  const wanted =
    shell !== undefined &&
    shell.workspace.role !== 'guest' &&
    shell.teams.some((team) => team.triage_enabled);
  const [read, setRead] = useState<{ workspaceId: string; counts: TriageCount[] } | null>(null);

  useEffect(() => {
    if (!wanted || workspaceId === undefined) return;
    let current = true;
    const load = () => {
      fetchTriageCounts(workspaceId).then(
        (counts) => {
          if (current) setRead({ workspaceId, counts });
        },
        // A read that fails keeps what was there: the number is a hint, not a promise.
        () => {},
      );
    };
    load();
    window.addEventListener('focus', load);
    listeners.add(load);
    const timer = setInterval(load, EVERY_MINUTE);
    return () => {
      current = false;
      window.removeEventListener('focus', load);
      listeners.delete(load);
      clearInterval(timer);
    };
  }, [wanted, workspaceId]);

  return useMemo(
    () => (wanted && read && read.workspaceId === workspaceId ? { counts: read.counts } : NONE),
    [wanted, read, workspaceId],
  );
}
