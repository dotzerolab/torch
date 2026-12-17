// What the handoff screens say to the server beyond the Inbox calls (`../inbox/api.ts`): the people one can send to, the
// send itself, and (further down) files, team load, the report and notification choices. Like the Inbox calls none of
// these is queued for later: an offline person is told so and nothing is kept.
import { apiFetch } from '../api.ts';
import type { HandoffDto, PersonRef } from '../inbox/types.ts';
import type { HandoffReport, TeamLoadPerson } from './types.ts';

const base = (workspaceId: string) => `/api/w/${workspaceId}`;

export type TeamPerson = PersonRef & { activated: boolean };

/** Who can receive a handoff: active people the caller may see, never a service account. */
export async function fetchTeam(workspaceId: string): Promise<TeamPerson[]> {
  const { people } = await apiFetch<{ people: TeamPerson[] }>(`${base(workspaceId)}/team`);
  return people;
}

export type SendInput = {
  title: string;
  body: string;
  message?: string;
  recipientIds: string[];
  project?: string;
  replyToId?: string;
  issueId?: string;
  attachmentIds?: string[];
};

/** Sends a handoff. The same key and content give the first answer again, so a retry cannot send twice. */
export async function sendHandoff(
  workspaceId: string,
  input: SendInput,
  idempotencyKey: string,
): Promise<HandoffDto> {
  const { handoff } = await apiFetch<{ handoff: HandoffDto }>(`${base(workspaceId)}/handoffs`, {
    method: 'POST',
    headers: { 'idempotency-key': idempotencyKey },
    body: JSON.stringify(input),
  });
  return handoff;
}

/** Drops a staged file that was never sent (a file removed from the composer). 404 when it is gone already. */
export async function deleteStagedFile(workspaceId: string, fileId: string): Promise<void> {
  await apiFetch(`${base(workspaceId)}/handoff-files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
  });
}

export async function fetchTeamLoad(workspaceId: string): Promise<TeamLoadPerson[]> {
  const { people } = await apiFetch<{ people: TeamLoadPerson[] }>(`${base(workspaceId)}/team-load`);
  return people;
}

/** The report of a period; `query` is built by `reportQuery` (`period=last_week`, `from=…&until=…`). */
export async function fetchReport(workspaceId: string, query: string): Promise<HandoffReport> {
  const { report } = await apiFetch<{ report: HandoffReport }>(
    `${base(workspaceId)}/handoff-report?${query}`,
  );
  return report;
}

export type Manifest = {
  files: { id: string; path: string; size: number; url: string }[];
  totalBytes: number;
};

/** One signed link per file, good for ten minutes; for a recipient it also moves their row from new to downloaded. */
export function fetchManifest(workspaceId: string, handoffId: string): Promise<Manifest> {
  return apiFetch<Manifest>(
    `${base(workspaceId)}/handoffs/${encodeURIComponent(handoffId)}/manifest`,
  );
}
