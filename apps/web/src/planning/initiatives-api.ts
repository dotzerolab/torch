// What the initiative screens say to the server (see `docs/api/projects.md`). Nothing here is called for a guest: initiatives
// are not for them, and the screens do not ask.
import type { InitiativeCreateInput, InitiativeUpdateInput } from '@torch/shared/planning/projects';
import { apiFetch } from '../api.ts';
import type { InitiativeDetailDto, InitiativeDto } from './types.ts';

const base = (workspaceId: string) => `/api/w/${workspaceId}`;

async function write<T>(
  workspaceId: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  return apiFetch<T>(`${base(workspaceId)}${path}`, {
    method,
    headers: { 'idempotency-key': crypto.randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export async function fetchInitiatives(workspaceId: string): Promise<InitiativeDto[]> {
  return (await apiFetch<{ initiatives: InitiativeDto[] }>(`${base(workspaceId)}/initiatives`))
    .initiatives;
}

export async function fetchInitiative(
  workspaceId: string,
  initiativeId: string,
): Promise<InitiativeDetailDto> {
  return (
    await apiFetch<{ initiative: InitiativeDetailDto }>(
      `${base(workspaceId)}/initiatives/${initiativeId}`,
    )
  ).initiative;
}

export async function createInitiative(
  workspaceId: string,
  input: InitiativeCreateInput,
): Promise<InitiativeDto> {
  return (await write<{ initiative: InitiativeDto }>(workspaceId, 'POST', '/initiatives', input))
    .initiative;
}

export async function updateInitiative(
  workspaceId: string,
  initiativeId: string,
  patch: InitiativeUpdateInput,
): Promise<void> {
  await write(workspaceId, 'PATCH', `/initiatives/${initiativeId}`, patch);
}

/** Replaces the projects the person sees on the initiative; links to projects they cannot see stay (the server keeps them). */
export async function setInitiativeProjects(
  workspaceId: string,
  initiativeId: string,
  projectIds: string[],
): Promise<void> {
  await write(workspaceId, 'PUT', `/initiatives/${initiativeId}/projects`, { projectIds });
}

export async function setInitiativeArchived(
  workspaceId: string,
  initiativeId: string,
  archived: boolean,
): Promise<void> {
  await write(
    workspaceId,
    'POST',
    `/initiatives/${initiativeId}/${archived ? 'archive' : 'unarchive'}`,
  );
}
