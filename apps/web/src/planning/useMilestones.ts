// The milestones of one project, for the control that picks one. They are read when the control is shown and again when the
// project changes; a project the person cannot read (404) has none.
import { useEffect, useState } from 'react';
import { fetchMilestones } from './projects-api.ts';
import type { MilestoneDto } from './types.ts';

export function useMilestones(
  workspaceId: string,
  projectId: string | null,
): { milestones: readonly MilestoneDto[]; ready: boolean } {
  const [state, setState] = useState<{
    projectId: string | null;
    milestones: MilestoneDto[];
  } | null>(null);
  useEffect(() => {
    if (projectId === null) return;
    let current = true;
    fetchMilestones(workspaceId, projectId).then(
      (milestones) => current && setState({ projectId, milestones }),
      () => current && setState({ projectId, milestones: [] }),
    );
    return () => {
      current = false;
    };
  }, [workspaceId, projectId]);
  if (projectId === null) return { milestones: [], ready: true };
  return state?.projectId === projectId
    ? { milestones: state.milestones, ready: true }
    : { milestones: [], ready: false };
}
