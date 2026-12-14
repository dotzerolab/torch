// What the project, milestone, update and initiative calls answer, as the web reads them. The server builds the same shapes
// (`docs/api/projects.md`); everything here is already limited to what the signed-in person may see.
import type { ProjectHealth, ProjectStatus } from '@torch/shared/db/schema';

export type { ProjectHealth, ProjectStatus };

/** The statuses in the order a person works through them (the schema's own order); the type keeps the list honest. */
export const PROJECT_STATUS_LIST = [
  'backlog',
  'planned',
  'started',
  'paused',
  'completed',
  'canceled',
] as const satisfies readonly ProjectStatus[];
export const PROJECT_HEALTH_LIST = [
  'on_track',
  'at_risk',
  'off_track',
] as const satisfies readonly ProjectHealth[];

export type ProjectProgress = { issues: number; done: number; points: number; donePoints: number };

export type ProjectDto = {
  id: string;
  name: string;
  icon: string | null;
  summary: string;
  /** Present on a single project, absent from a list. */
  content?: string;
  leadId: string | null;
  status: ProjectStatus;
  startDate: string | null;
  targetDate: string | null;
  health: ProjectHealth | null;
  healthAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** The teams of the project the person sees; the others are not named anywhere. */
  teamIds: string[];
  memberIds: string[];
  progress: ProjectProgress;
  /** Not a guest, and sees every team of the project. */
  canEdit: boolean;
};

export type MilestoneDto = {
  id: string;
  projectId: string;
  name: string;
  description: string;
  targetDate: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  issues: number;
  done: number;
};

export type ProjectUpdateDto = {
  id: string;
  projectId: string;
  authorId: string | null;
  health: ProjectHealth;
  /** Blank for a deleted update. */
  body: string;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
};

export type InitiativeRollup = {
  projectCount: number;
  statusCounts: Record<ProjectStatus, number>;
  averageProgress: number;
};

export type InitiativeDto = {
  id: string;
  name: string;
  description: string;
  ownerId: string | null;
  targetDate: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  projectIds: string[];
  rollup: InitiativeRollup;
};

export type InitiativeDetailDto = Omit<InitiativeDto, 'projectIds'> & { projects: ProjectDto[] };
