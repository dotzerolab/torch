// What the Inbox says to the server. Handoff actions are never queued for later: an offline person is told so and
// nothing is kept, so these calls go straight through `apiFetch` (not the outbox). A refusal rejects with an `ApiError`.
import type { HandoffStatus } from '@torch/shared/handoff';
import { apiFetch } from '../api.ts';
import type { HandoffDto, NotificationDto, RecipientDto } from './types.ts';

const PAGE = 100;
/** A very long backlog is read in this many pages; the rest waits for the person to deal with the first ones. */
const MAX_PAGES = 5;

const base = (workspaceId: string) => `/api/w/${workspaceId}`;

async function readAll<K extends string, T>(path: string, query: string, field: K): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const suffix: string = `?limit=${PAGE}${query}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
    const answer: Record<K, T[]> & { nextCursor: string | null } = await apiFetch(path + suffix);
    items.push(...answer[field]);
    cursor = answer.nextCursor;
    if (cursor === null) break;
  }
  return items;
}

/** The handoffs sent to me, open ones (new, downloaded, working) unless `includeClosed`. */
export const fetchInbox = (
  workspaceId: string,
  options: { includeClosed?: boolean } = {},
): Promise<HandoffDto[]> =>
  readAll(
    `${base(workspaceId)}/handoffs/inbox`,
    options.includeClosed ? '&includeClosed=true' : '',
    'handoffs',
  );

/** The handoffs I sent, unreleased ones (still inside the undo window) included; open ones unless `includeClosed`. */
export const fetchSent = (
  workspaceId: string,
  options: { includeClosed?: boolean } = {},
): Promise<HandoffDto[]> =>
  readAll(
    `${base(workspaceId)}/handoffs/sent`,
    options.includeClosed ? '&includeClosed=true' : '',
    'handoffs',
  );

export async function fetchHandoff(workspaceId: string, id: string): Promise<HandoffDto> {
  const { handoff } = await apiFetch<{ handoff: HandoffDto }>(
    `${base(workspaceId)}/handoffs/${encodeURIComponent(id)}`,
  );
  return handoff;
}

/** Opens a handoff as a recipient: the same answer as `fetchHandoff`, and my own row moves from new to downloaded once. */
export async function takeHandoff(workspaceId: string, id: string): Promise<HandoffDto> {
  const { handoff } = await apiFetch<{ handoff: HandoffDto }>(
    `${base(workspaceId)}/handoffs/${encodeURIComponent(id)}/take`,
    { method: 'POST' },
  );
  return handoff;
}

/** Moves my own row of a handoff (downloaded, working or done; done back to working is a reopen). */
export async function setStatus(
  workspaceId: string,
  id: string,
  status: Exclude<HandoffStatus, 'new'>,
): Promise<RecipientDto> {
  const { recipient } = await apiFetch<{ recipient: RecipientDto }>(
    `${base(workspaceId)}/handoffs/${encodeURIComponent(id)}/status`,
    { method: 'POST', body: JSON.stringify({ status }) },
  );
  return recipient;
}

/** My notifications, newest first (the archived ones are not listed). */
export const fetchNotifications = (
  workspaceId: string,
  options: { unreadOnly?: boolean } = {},
): Promise<NotificationDto[]> =>
  readAll(
    `${base(workspaceId)}/notifications`,
    options.unreadOnly ? '&unreadOnly=true' : '',
    'notifications',
  );

/** Marks the given notifications read, or all of them; resolves to how many changed. */
export async function markRead(workspaceId: string, which: string[] | 'all'): Promise<number> {
  const { updated } = await apiFetch<{ updated: number }>(
    `${base(workspaceId)}/notifications/read`,
    { method: 'POST', body: JSON.stringify(which === 'all' ? { all: true } : { ids: which }) },
  );
  return updated;
}

/** Archives the given notifications (they are marked read too); resolves to how many changed. */
export async function archiveNotifications(workspaceId: string, ids: string[]): Promise<number> {
  const { updated } = await apiFetch<{ updated: number }>(
    `${base(workspaceId)}/notifications/archive`,
    { method: 'POST', body: JSON.stringify({ ids }) },
  );
  return updated;
}

/** How many notifications are unread (the server stops counting at 1000). */
export async function fetchUnreadCount(workspaceId: string): Promise<number> {
  const { count } = await apiFetch<{ count: number }>(`${base(workspaceId)}/notifications/count`);
  return count;
}

/** The handoffs of the reply thread of one handoff, oldest first (only the ones I am a party to). */
export async function fetchThread(workspaceId: string, id: string): Promise<HandoffDto[]> {
  const { handoffs } = await apiFetch<{ handoffs: HandoffDto[] }>(
    `${base(workspaceId)}/handoffs/${encodeURIComponent(id)}/thread`,
  );
  return handoffs;
}

export type NudgeResult = {
  nudged: { recipientId: string; nudgeCount: number; nextAllowedAt: string }[];
  skipped: { recipientId: string; reason: 'too_soon' | 'closed'; retryAfterSeconds?: number }[];
};

/** Nudges one recipient (or every one who has not finished). 429 `nudge_too_soon` says when to try again. */
export function nudgeHandoff(
  workspaceId: string,
  id: string,
  recipientId?: string,
): Promise<NudgeResult> {
  return apiFetch<NudgeResult>(`${base(workspaceId)}/handoffs/${encodeURIComponent(id)}/nudge`, {
    method: 'POST',
    body: JSON.stringify(recipientId === undefined ? {} : { recipientId }),
  });
}

/** The sender closes the handoff for some recipients: it leaves their inbox, with no notification. */
export function closeFor(
  workspaceId: string,
  id: string,
  recipientIds: string[],
): Promise<{ closed: string[] }> {
  return apiFetch(`${base(workspaceId)}/handoffs/${encodeURIComponent(id)}/close`, {
    method: 'POST',
    body: JSON.stringify({ recipientIds }),
  });
}

/** The sender cancels the handoff: it leaves every inbox and its files are removed. */
export function cancelHandoff(workspaceId: string, id: string): Promise<{ id: string }> {
  return apiFetch(`${base(workspaceId)}/handoffs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
  });
}

/** The sender withdraws a handoff inside the 60-second window (409 `already_released` after it). */
export function undoSend(workspaceId: string, id: string): Promise<{ id: string }> {
  return apiFetch(`${base(workspaceId)}/handoffs/${encodeURIComponent(id)}/undo`, {
    method: 'POST',
  });
}
