// The issues of one project, as the issue list wants them. A project spans teams and its issues do not fit in a live shape
// (that would add one per team), so the list is read over REST and kept fresh like the rest of the project screen; the
// states and labels of each team the person sees are snapshots, which keep no connection.
import { useLiveQuery } from '@tanstack/react-db';
import { useMemo } from 'react';
import { useMembers } from '../comments/useMembers.ts';
import { composeTeamData, type TeamData } from '../issues/data.ts';
import type { IssueRow } from '../issues/model/engine.ts';
import { buildRows } from '../issues/model/row-model.ts';
import { every, type Source, useRowsOf } from '../issues/useMyIssues.ts';
import { fetchProjectIssues, type IssueOfProjectDto } from '../planning/projects-api.ts';
import type { ProjectDto } from '../planning/types.ts';
import { useProjects } from '../planning/useProjects.ts';
import { type Remote, useRemote } from '../planning/useRemote.ts';
import type {
  SyncedIssue,
  SyncedIssueLabel,
  SyncedLabel,
  SyncedTeam,
  SyncedWorkflowState,
} from '../sync/collections.ts';
import type { ShapeKey } from '../sync/registry.ts';
import { useSnapshot, useSnapshots } from '../sync/snapshot-hooks.ts';

const toSynced = (workspaceId: string, issue: IssueOfProjectDto): SyncedIssue => ({
  id: issue.id,
  workspace_id: workspaceId,
  team_id: issue.teamId,
  number: issue.number,
  title: issue.title,
  state_id: issue.stateId,
  priority: issue.priority,
  assignee_id: issue.assigneeId,
  creator_id: issue.creatorId,
  created_at: issue.createdAt,
  updated_at: issue.updatedAt,
  archived_at: issue.archivedAt,
  estimate: issue.estimate,
  due_date: issue.dueDate,
  parent_id: issue.parentId,
  sort_order: issue.sortOrder,
  started_at: issue.startedAt,
  completed_at: issue.completedAt,
  canceled_at: issue.canceledAt,
  cycle_id: issue.cycleId,
  project_id: issue.projectId,
  project_milestone_id: issue.projectMilestoneId,
});

export function useProjectIssues(
  workspaceId: string,
  project: ProjectDto,
  teams: readonly SyncedTeam[],
): {
  remote: Remote<IssueOfProjectDto[]>;
  rows: IssueRow[];
  data: TeamData;
  names: ReadonlyMap<string, string>;
  ready: boolean;
} {
  const remote = useRemote(
    () => fetchProjectIssues(workspaceId, project.id),
    `issues:${project.id}`,
  );
  const { members } = useMembers(workspaceId);
  const projects = useProjects(workspaceId);
  const workspaceLabelsCollection = useSnapshot({ kind: 'workspaceLabels', workspaceId });
  const workspaceLabels = useLiveQuery({
    query: (q) => q.from({ row: workspaceLabelsCollection }),
  });

  // Only the teams the person sees, whatever the project lists.
  const projectTeams = useMemo(
    () => teams.filter((team) => project.teamIds.includes(team.id)),
    [teams, project.teamIds],
  );
  const teamKeys = useMemo(
    () => new Map(projectTeams.map((team) => [team.id, team.key])),
    [projectTeams],
  );
  const keys = useMemo<ShapeKey[]>(
    () =>
      projectTeams.flatMap((team) => [
        { kind: 'workflowStates', workspaceId, teamId: team.id } as const,
        { kind: 'labels', workspaceId, teamId: team.id } as const,
      ]),
    [projectTeams, workspaceId],
  );
  const collections = useSnapshots(keys) as unknown as Source<never>[];
  const states = useRowsOf(every(collections, 0) as unknown as Source<SyncedWorkflowState>[]);
  const labels = useRowsOf(every(collections, 1) as unknown as Source<SyncedLabel>[]);

  const issues = useMemo(
    () =>
      (remote.data ?? [])
        .filter((issue) => teamKeys.has(issue.teamId))
        .map((issue) => toSynced(workspaceId, issue)),
    [remote.data, teamKeys, workspaceId],
  );
  const rows = useMemo(() => {
    const links: SyncedIssueLabel[] = (remote.data ?? []).flatMap((issue) =>
      issue.labelIds.map((labelId) => ({
        workspace_id: workspaceId,
        team_id: issue.teamId,
        issue_id: issue.id,
        label_id: labelId,
      })),
    );
    return buildRows(issues, links, teamKeys);
  }, [issues, remote.data, teamKeys, workspaceId]);

  const ready =
    remote.status !== 'loading' && workspaceLabels.isReady && states.ready && labels.ready;
  const data = useMemo(
    () => ({
      ...composeTeamData({
        states: states.rows,
        labels: labels.rows,
        workspaceLabels: workspaceLabels.data,
        members,
        ready,
        statesReady: states.ready,
        teams: projectTeams,
        projects: projects.ready ? projects.projects : undefined,
      }),
      teamKeys,
    }),
    [
      states.rows,
      states.ready,
      labels.rows,
      workspaceLabels.data,
      members,
      ready,
      projectTeams,
      teamKeys,
      projects.ready,
      projects.projects,
    ],
  );
  const names = useMemo(
    () =>
      new Map<string, string>([
        ...data.members.map((member) => [member.id, member.name] as const),
        ...[...data.membersById].map(([id, member]) => [id, member.name] as const),
        ...projectTeams.map((team) => [team.id, team.name] as const),
      ]),
    [data.members, data.membersById, projectTeams],
  );
  return { remote, rows, data, names, ready };
}
