import { type Actor, canEditIssue, type TeamAccess } from '@torch/shared/permissions';
import { useContext, useMemo } from 'react';
import { ShellContext } from '../shell/ShellContext.ts';

const EVERYTHING = () => true;

/**
 * Whether the signed-in person may edit an issue, from the permission module of `@torch/shared` (never a second
 * definition of the rule). A guest edits only the issues they created; owner, admin and member edit them all, for
 * whom this is one constant function, so a list of 10,000 rows pays nothing. Call it once per screen and pass the
 * answer down, not once per row. Only decides what to offer: the server refuses what is not allowed on its own.
 */
export function useCanEditIssue(): (issue: { creator_id: string }) => boolean {
  const workspace = useContext(ShellContext)?.workspace;
  const role = workspace?.role;
  const memberId = workspace?.memberId;
  const workspaceId = workspace?.id;
  return useMemo((): ((issue: { creator_id: string }) => boolean) => {
    if (role !== 'guest' || memberId === undefined || workspaceId === undefined) return EVERYTHING;
    // The teams the screens list are the ones the server shows this person, so each one is a team they can see.
    const team: TeamAccess = { id: 'listed', workspaceId, private: false };
    const actor: Actor = { workspaceId, memberId, role, teamIds: new Set([team.id]) };
    return (issue) => canEditIssue(actor, team, { creatorId: issue.creator_id });
  }, [role, memberId, workspaceId]);
}
