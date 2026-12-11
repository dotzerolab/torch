// How many issues wait in the triage queue of each team the person can act on. The sidebar shows the number beside the
// queue; the queue screen brings the real answer (a read of the server, refreshed as the queue changes).

export type TriageCount = { teamId: string; count: number };
export type TriageCounts = { counts: TriageCount[] };

const NONE: TriageCounts = { counts: [] };

/** The counts of the triage queues, one per team that has one. Empty until the queue is read. */
export function useTriageCounts(): TriageCounts {
  return NONE;
}
