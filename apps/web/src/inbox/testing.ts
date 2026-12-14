// Plain objects for the tests of the Inbox: a handoff as a recipient reads it, and a notification.
import type { HandoffDto, NotificationDto, RecipientDto } from './types.ts';

export const ME = { id: 'me', name: 'Me Myself', handle: 'me' };
export const OTHER = { id: 'ann', name: 'Ann Sender', handle: 'ann' };

export function recipient(
  who: { id: string; name: string; handle: string },
  extra: Partial<RecipientDto> = {},
): RecipientDto {
  return {
    member: who,
    status: 'new',
    statusChangedAt: '2026-01-01T10:00:00.000Z',
    closedBySender: false,
    nudgeCount: 0,
    lastNudgedAt: null,
    unreachable: false,
    ...extra,
  };
}

export function handoff(id: string, extra: Partial<HandoffDto> = {}): HandoffDto {
  return {
    id,
    number: 1,
    title: `Handoff ${id}`,
    body: 'The body',
    message: null,
    project: null,
    sender: OTHER,
    replyToId: null,
    issue: null,
    createdAt: '2026-01-01T10:00:00.000Z',
    releaseAt: '2026-01-01T10:01:00.000Z',
    releasedAt: '2026-01-01T10:01:00.000Z',
    canceledAt: null,
    recipients: [recipient(ME)],
    attachments: [],
    ...extra,
  };
}

export function notification(id: string, extra: Partial<NotificationDto> = {}): NotificationDto {
  return {
    id,
    kind: 'mention',
    createdAt: '2026-01-01T10:00:00.000Z',
    readAt: null,
    actor: OTHER,
    issue: { id: 'i1', identifier: 'ENG-1', title: 'An issue' },
    handoff: null,
    comment: null,
    state: null,
    ...extra,
  };
}
