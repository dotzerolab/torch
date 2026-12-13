// What the triage queue says to the server: one action on one issue, and the counts of the queues.
import { apiFetch } from '../api.ts';
import { awaitSynced } from '../sync/collections.ts';
import type { TriageCount } from './useTriageCounts.ts';

export type TriageBody =
  | { action: 'accept'; stateId?: string; assigneeId?: string }
  | { action: 'decline'; comment?: string }
  | { action: 'duplicate'; duplicateOfIssueId: string };

/**
 * Sends one action on an issue and waits until the shape of the team shows it, so the queue on screen already has the
 * issue gone. The call is not queued for later: a person who is offline is told so, and nothing is kept. A refusal rejects
 * with an `ApiError` (409 `not_in_triage` for an issue somebody else already dealt with).
 */
export async function sendTriage(
  workspaceId: string,
  issueId: string,
  body: TriageBody,
  issues: Parameters<typeof awaitSynced>[0],
): Promise<void> {
  const { txid } = await apiFetch<{ txid: number }>(
    `/api/w/${workspaceId}/issues/${issueId}/triage`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'idempotency-key': crypto.randomUUID() },
    },
  );
  await awaitSynced(issues, txid);
}

/** How many issues wait in each queue the person works. */
export async function fetchTriageCounts(workspaceId: string): Promise<TriageCount[]> {
  const { counts } = await apiFetch<{ counts: TriageCount[] }>(
    `/api/w/${workspaceId}/triage/counts`,
  );
  return counts;
}
