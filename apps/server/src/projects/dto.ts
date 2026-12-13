// What the project routes answer. A project is read by one person, through the teams that person sees: `teamIds` lists
// only those, the progress counts only the issues of those teams, and a lead or member the reader may not see is left
// out. Nothing here says that a team was left out, except `canEdit` (a person who does not see every team of a project
// does not edit it).
import type { ProjectRow } from '@torch/shared/db/schema';

export type ProjectProgress = {
  /** Issues of the project in teams the reader sees, leaving out archived and canceled ones. */
  issues: number;
  done: number;
  /** The sum of the estimates of those issues (an issue without one counts 0). */
  points: number;
  donePoints: number;
};

export type ProjectDto = {
  id: string;
  name: string;
  icon: string | null;
  summary: string;
  /** Present on a single project, absent from a list: the long text never rides a list. */
  content?: string;
  leadId: string | null;
  status: ProjectRow['status'];
  startDate: string | null;
  targetDate: string | null;
  health: ProjectRow['health'];
  healthAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** The teams of the project that the reader sees. */
  teamIds: string[];
  memberIds: string[];
  progress: ProjectProgress;
  /** Whether the reader may change the project: not a guest, and sees every team of it. */
  canEdit: boolean;
};

/** What a read adds to the stored row. */
export type ProjectExtras = {
  teamIds: string[];
  memberIds: string[];
  leadVisible: boolean;
  progress: ProjectProgress;
  canEdit: boolean;
};

export const EMPTY_PROGRESS: ProjectProgress = { issues: 0, done: 0, points: 0, donePoints: 0 };

export function toProjectDto(
  row: Omit<ProjectRow, 'content'> & { content?: string },
  extras: ProjectExtras,
): ProjectDto {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    summary: row.summary,
    ...(row.content === undefined ? {} : { content: row.content }),
    leadId: extras.leadVisible ? row.leadId : null,
    status: row.status,
    startDate: row.startDate,
    targetDate: row.targetDate,
    health: row.health,
    healthAt: row.healthAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: row.archivedAt?.toISOString() ?? null,
    teamIds: extras.teamIds,
    memberIds: extras.memberIds,
    progress: extras.progress,
    canEdit: extras.canEdit,
  };
}

export type MilestoneDto = {
  id: string;
  projectId: string;
  name: string;
  description: string;
  targetDate: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  /** Issues in this milestone, in teams the reader sees, leaving out archived and canceled ones. */
  issues: number;
  done: number;
};

export type ProjectUpdateDto = {
  id: string;
  projectId: string;
  /** Null when the reader may not see the author (a guest sees only people who share a team with them). */
  authorId: string | null;
  health: NonNullable<ProjectRow['health']>;
  /** Blank for a deleted update. */
  body: string;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
};
