// What the project screens say to the server. Every write asks for an idempotency key (a retry does not repeat it) and,
// when it worked, asks the store to read the list again so the screen shows what the server now holds.
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import type {
  MilestoneCreateInput,
  MilestoneUpdateInput,
  ProjectCreateInput,
  ProjectUpdateEditInput,
  ProjectUpdateInput,
  ProjectUpdatePostInput,
} from '@torch/shared/planning/projects';
import { apiFetch } from '../api.ts';
import { projectsStore } from './projects-store.ts';
import type { MilestoneDto, ProjectDto, ProjectUpdateDto } from './types.ts';

const base = (workspaceId: string) => `/api/w/${workspaceId}`;

async function write<T>(
  workspaceId: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const result = await apiFetch<T>(`${base(workspaceId)}${path}`, {
    method,
    headers: { 'idempotency-key': crypto.randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  void projectsStore.refresh(workspaceId);
  return result;
}

export async function createProject(
  workspaceId: string,
  input: ProjectCreateInput,
): Promise<ProjectDto> {
  const { project } = await write<{ project: ProjectDto }>(workspaceId, 'POST', '/projects', input);
  return project;
}

export type ProjectDocumentDto = {
  id: string;
  teamId: string;
  title: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
};

const read = <T>(workspaceId: string, path: string): Promise<T> =>
  apiFetch<T>(`${base(workspaceId)}${path}`);

/** One project with its text (a list leaves the text out). */
export async function fetchProject(workspaceId: string, projectId: string): Promise<ProjectDto> {
  return (await read<{ project: ProjectDto }>(workspaceId, `/projects/${projectId}`)).project;
}

export async function updateProject(
  workspaceId: string,
  projectId: string,
  patch: ProjectUpdateInput,
): Promise<void> {
  await write(workspaceId, 'PATCH', `/projects/${projectId}`, patch);
}

export async function setProjectArchived(
  workspaceId: string,
  projectId: string,
  archived: boolean,
): Promise<void> {
  await write(workspaceId, 'POST', `/projects/${projectId}/${archived ? 'archive' : 'unarchive'}`);
}

export async function fetchMilestones(
  workspaceId: string,
  projectId: string,
): Promise<MilestoneDto[]> {
  return (
    await read<{ milestones: MilestoneDto[] }>(workspaceId, `/projects/${projectId}/milestones`)
  ).milestones;
}

export async function createMilestone(
  workspaceId: string,
  projectId: string,
  input: MilestoneCreateInput,
): Promise<void> {
  await write(workspaceId, 'POST', `/projects/${projectId}/milestones`, input);
}

export async function updateMilestone(
  workspaceId: string,
  milestoneId: string,
  patch: MilestoneUpdateInput,
): Promise<void> {
  await write(workspaceId, 'PATCH', `/milestones/${milestoneId}`, patch);
}

export async function deleteMilestone(workspaceId: string, milestoneId: string): Promise<void> {
  await write(workspaceId, 'DELETE', `/milestones/${milestoneId}`);
}

export async function orderMilestones(
  workspaceId: string,
  projectId: string,
  milestoneIds: string[],
): Promise<void> {
  await write(workspaceId, 'PUT', `/projects/${projectId}/milestones/order`, { milestoneIds });
}

export async function fetchUpdates(
  workspaceId: string,
  projectId: string,
): Promise<ProjectUpdateDto[]> {
  return (
    await read<{ updates: ProjectUpdateDto[] }>(
      workspaceId,
      `/projects/${projectId}/updates?limit=100`,
    )
  ).updates;
}

export async function postUpdate(
  workspaceId: string,
  projectId: string,
  input: ProjectUpdatePostInput,
): Promise<void> {
  await write(workspaceId, 'POST', `/projects/${projectId}/updates`, input);
}

export async function editUpdate(
  workspaceId: string,
  updateId: string,
  patch: ProjectUpdateEditInput,
): Promise<void> {
  await write(workspaceId, 'PATCH', `/project-updates/${updateId}`, patch);
}

export async function deleteUpdate(workspaceId: string, updateId: string): Promise<void> {
  await write(workspaceId, 'DELETE', `/project-updates/${updateId}`);
}

/** The documents of the project that belong to teams the person sees. */
export async function fetchProjectDocuments(
  workspaceId: string,
  projectId: string,
): Promise<ProjectDocumentDto[]> {
  return (
    await read<{ documents: ProjectDocumentDto[] }>(
      workspaceId,
      `/projects/${projectId}/documents?includeArchived=true`,
    )
  ).documents;
}

/** A new, untitled-to-be document of one team of the project; resolves with its id. */
export async function createProjectDocument(
  workspaceId: string,
  teamId: string,
  input: { title: string; projectId: string },
): Promise<string> {
  const { document } = await write<{ document: { id: string } }>(
    workspaceId,
    'POST',
    `/teams/${teamId}/documents`,
    input,
  );
  return document.id;
}

export type IssueOfProjectDto = {
  id: string;
  teamId: string;
  number: number;
  title: string;
  stateId: string;
  priority: number;
  estimate: number | null;
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  cycleId: string | null;
  projectId: string | null;
  projectMilestoneId: string | null;
  dueDate: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  canceledAt: string | null;
  archivedAt: string | null;
  labelIds: string[];
};

/** Every issue of the project in the teams the person sees, read to the end (a change shows up about 10 s after it). */
export async function fetchProjectIssues(
  workspaceId: string,
  projectId: string,
): Promise<IssueOfProjectDto[]> {
  const found: IssueOfProjectDto[] = [];
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ projectId, limit: '100' });
    if (cursor !== null) query.set('cursor', cursor);
    const page: { issues: IssueOfProjectDto[]; nextCursor: string | null } = await read(
      workspaceId,
      `/issues?${query}`,
    );
    found.push(...page.issues);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return found;
}

/** One change to one issue of the list (the same call the issue screens make). */
export async function patchIssue(
  workspaceId: string,
  issueId: string,
  patch: IssueUpdateInput,
): Promise<void> {
  await apiFetch(`${base(workspaceId)}/issues/${issueId}`, {
    method: 'PATCH',
    headers: { 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify(patch),
  });
}
