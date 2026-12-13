// The endpoint cases of projects, milestones, project updates and initiatives, spread into `ENDPOINTS` (`endpoints.ts`). The slice that adds the routes appends its cases
// here and its rows to `permissions/http-rows-projects.ts`.
import type { EndpointCase, Ids } from './endpoints.ts';

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;

export const PROJECT_ENDPOINTS: EndpointCase[] = [
  // ---- documents of a project: whoever sees the project reads the documents of the teams they see ----
  {
    name: 'project documents: list (public project)',
    method: 'GET',
    path: (ids) => `${api(ids)}/projects/${ids.projectId}/documents`,
    minRole: 'guest',
  },
  {
    name: 'project documents: list (private-only project)',
    method: 'GET',
    path: (ids) => `${api(ids)}/projects/${ids.privateOnlyProjectId}/documents`,
    minRole: 'owner',
    alsoAllowed: ['member'],
  },
  {
    name: 'project documents: list (mixed project)',
    method: 'GET',
    path: (ids) => `${api(ids)}/projects/${ids.mixedProjectId}/documents`,
    // A public team nobody but the owner is in, and the private team: the guest sees neither.
    minRole: 'member',
  },
];
