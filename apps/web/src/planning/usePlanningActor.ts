import type { Actor, TeamAccess } from '@torch/shared/permissions';
import { useMemo } from 'react';
import { useShell } from '../shell/ShellContext.ts';

/**
 * Who the person is, in the form the permission functions take, and the teams of a project that they see (the shell's
 * teams are the ones the server shows them, so a team the person does not see is never among them).
 */
export function usePlanningActor(): {
  actor: Actor;
  accessOf: (teamIds: readonly string[]) => TeamAccess[];
} {
  const { workspace, teams } = useShell();
  return useMemo(() => {
    const actor: Actor = {
      workspaceId: workspace.id,
      memberId: workspace.memberId,
      role: workspace.role,
      teamIds: new Set(teams.map((team) => team.id)),
    };
    const known = new Map(teams.map((team) => [team.id, team]));
    return {
      actor,
      accessOf: (teamIds) =>
        teamIds.flatMap((id) => {
          const team = known.get(id);
          return team
            ? [{ id: team.id, workspaceId: team.workspace_id, private: team.private }]
            : [];
        }),
    };
  }, [workspace.id, workspace.memberId, workspace.role, teams]);
}
