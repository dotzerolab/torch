// What the project screens say to the server. Every write asks for an idempotency key (a retry does not repeat it) and,
// when it worked, asks the store to read the list again so the screen shows what the server now holds.
import type { ProjectCreateInput } from '@torch/shared/planning/projects';
import { apiFetch } from '../api.ts';
import { projectsStore } from './projects-store.ts';
import type { ProjectDto } from './types.ts';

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
