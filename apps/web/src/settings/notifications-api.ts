// The person's choices of what reaches them, per kind of notification: in the app and by email. The server answers every
// kind, with the default for one the person never set; saving stores the listed kinds and answers every kind again.
import { apiFetch } from '../api.ts';

export type NotificationPreference = { kind: string; inApp: boolean; email: boolean };

export async function fetchPreferences(workspaceId: string): Promise<NotificationPreference[]> {
  const { preferences } = await apiFetch<{ preferences: NotificationPreference[] }>(
    `/api/w/${workspaceId}/notification-preferences`,
  );
  return preferences;
}

export async function savePreferences(
  workspaceId: string,
  preferences: NotificationPreference[],
): Promise<NotificationPreference[]> {
  const answer = await apiFetch<{ preferences: NotificationPreference[] }>(
    `/api/w/${workspaceId}/notification-preferences`,
    { method: 'PUT', body: JSON.stringify({ preferences }) },
  );
  return answer.preferences;
}
