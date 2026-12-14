// The number on the sidebar entry: my unread notifications, minus the "received" ones whose handoff is in the Inbox list
// (the list shows the handoff itself, never that notification), plus the handoffs I have not opened yet. A received
// handoff therefore counts once while it is new and not at all after it is opened, even when its notification is unread.
import { useCallback } from 'react';
import { fetchInbox, fetchNotifications, fetchUnreadCount } from './api.ts';
import { newHandoffCount } from './merge.ts';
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
      if (unread === 0) return fresh;
      const notifications = await fetchNotifications(workspaceId, { unreadOnly: true });
      const listed = new Set(handoffs.map((h) => h.id));
      const hidden = notifications.filter(
        (n) => n.kind === 'handoff_received' && n.handoff !== null && listed.has(n.handoff.id),
      ).length;
      return Math.max(unread - hidden, 0) + fresh;
    }, [workspaceId, memberId]),
  );
  return data ?? 0;
}
