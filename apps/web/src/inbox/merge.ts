// Puts the handoffs I received and my notifications into one list, newest first.
import type { HandoffStatus } from '@torch/shared/handoff';
import type { HandoffDto, InboxItem, NotificationDto } from './types.ts';

/** The status of the viewer's own row of a handoff, or null when the viewer is no recipient of it. */
export function ownStatus(handoff: HandoffDto, memberId: string): HandoffStatus | null {
  return handoff.recipients.find((r) => r.member.id === memberId)?.status ?? null;
}

/** How many of the handoffs the viewer has not opened yet. */
export function newHandoffCount(handoffs: readonly HandoffDto[], memberId: string): number {
  return handoffs.filter((handoff) => ownStatus(handoff, memberId) === 'new').length;
}

const KIND_ORDER = { handoff: 0, notification: 1 } as const;

/**
 * Handoffs (dated by their release: that is when they reached the person) and notifications, newest first. The same
 * moment sorts a handoff before a notification and then by id, so a refresh never reorders what did not change. The
 * "received" notification of a handoff that is in the list is left out: the handoff is that line.
 */
export function mergeInbox(
  handoffs: readonly HandoffDto[],
  notifications: readonly NotificationDto[],
): InboxItem[] {
  const shown = new Set(handoffs.map((handoff) => handoff.id));
  const items: InboxItem[] = [
    ...handoffs.map(
      (handoff): InboxItem => ({
        kind: 'handoff',
        key: `handoff:${handoff.id}`,
        id: handoff.id,
        createdAt: handoff.releasedAt ?? handoff.createdAt,
        handoff,
      }),
    ),
    ...notifications
      .filter(
        (notification) =>
          !(
            notification.kind === 'handoff_received' &&
            notification.handoff !== null &&
            shown.has(notification.handoff.id)
          ),
      )
      .map(
        (notification): InboxItem => ({
          kind: 'notification',
          key: `notification:${notification.id}`,
          id: notification.id,
          createdAt: notification.createdAt,
          notification,
        }),
      ),
  ];
  return items.sort((a, b) => {
    const byTime = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (byTime !== 0 && !Number.isNaN(byTime)) return byTime;
    if (a.kind !== b.kind) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
