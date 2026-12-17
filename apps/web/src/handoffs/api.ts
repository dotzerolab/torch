// What the handoff screens say to the server beyond the Inbox calls (`../inbox/api.ts`): the people one can send to, the
// send itself, and (further down) files, team load, the report and notification choices. Like the Inbox calls none of
// these is queued for later: an offline person is told so and nothing is kept.
import { apiFetch } from '../api.ts';
import type { HandoffDto, PersonRef } from '../inbox/types.ts';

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
