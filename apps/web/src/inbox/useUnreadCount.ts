// The number on the sidebar entry: my unread notifications plus the handoffs I have not opened. A received handoff has
// both a "received" notification and a row of its own, and counts once.
import { useCallback } from 'react';
import { fetchInbox, fetchNotifications, fetchUnreadCount } from './api.ts';
import { newHandoffCount, ownStatus } from './merge.ts';
import { usePolled } from './usePolled.ts';

export function useUnreadCount(workspaceId: string, memberId: string): number {
  const { data } = usePolled(
    `${workspaceId}:${memberId}`,
    useCallback(async () => {
      const [unread, handoffs] = await Promise.all([
        fetchUnreadCount(workspaceId),
        fetchInbox(workspaceId),
      ]);
      const fresh = newHandoffCount(handoffs, memberId);
      if (unread === 0 || fresh === 0) return unread + fresh;
      // Both kinds are waiting: take off the notifications whose handoff is one of the new ones.
      const notifications = await fetchNotifications(workspaceId, { unreadOnly: true });
      const newIds = new Set(
        handoffs.filter((h) => ownStatus(h, memberId) === 'new').map((h) => h.id),
      );
      const doubled = notifications.filter(
        (n) => n.kind === 'handoff_received' && n.handoff !== null && newIds.has(n.handoff.id),
      ).length;
      return unread - doubled + fresh;
    }, [workspaceId, memberId]),
  );
  return data ?? 0;
}
