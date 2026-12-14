// The members of the workspace, for the names of leads, authors and owners. It reads the `members` shape the app already
// keeps open for the issue screens: the planning screens add no shape of their own (sync budget, ADR 0001).
import { useLiveQuery } from '@tanstack/react-db';
import { useMemo } from 'react';
import type { SyncedMember } from '../sync/collections.ts';
import { useShape } from '../sync/shapes.ts';

export type Members = {
  /** Every member, deactivated people and service accounts included (a name still has to resolve). */
  members: SyncedMember[];
  byId: ReadonlyMap<string, SyncedMember>;
  ready: boolean;
};

export function useMembers(workspaceId: string): Members {
  const collection = useShape({ kind: 'members', workspaceId });
  const rows = useLiveQuery({ query: (q) => q.from({ row: collection }) });
  const { data, isReady } = rows;
  return useMemo(
    () => ({
      members: data as SyncedMember[],
      byId: new Map((data as SyncedMember[]).map((member) => [member.id, member])),
      ready: isReady,
    }),
    [data, isReady],
  );
}
