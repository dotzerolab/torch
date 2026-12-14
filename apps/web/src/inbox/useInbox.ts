// The Inbox list: the handoffs sent to me and my notifications, merged newest first and kept fresh (see `usePolled`).
import { useCallback, useMemo } from 'react';
import { fetchInbox, fetchNotifications } from './api.ts';
import { mergeInbox } from './merge.ts';
import type { InboxItem } from './types.ts';
import { usePolled } from './usePolled.ts';

export type UseInbox = {
  items: InboxItem[];
  /** No answer yet. */
  loading: boolean;
  /** The last read failed: `items` is the last good answer (or empty when there never was one). */
  error: unknown;
  refresh: () => Promise<void>;
};

export function useInbox(
  workspaceId: string,
  options: { memberId: string; includeClosed?: boolean },
): UseInbox {
  const includeClosed = options.includeClosed === true;
  const { data, loading, error, refresh } = usePolled(
    `${workspaceId}:${options.memberId}:${includeClosed}`,
    useCallback(async () => {
      const [handoffs, notifications] = await Promise.all([
        fetchInbox(workspaceId, { includeClosed }),
        fetchNotifications(workspaceId),
      ]);
      return mergeInbox(handoffs, notifications);
    }, [workspaceId, includeClosed]),
  );
  const items = useMemo(() => data ?? [], [data]);
  return { items, loading, error, refresh };
}
