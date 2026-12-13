// The endpoint cases of projects, milestones, project updates and initiatives, spread into `ENDPOINTS` (`endpoints.ts`), and
// the hand-written rows that go with them in `permissions/http-rows-projects.ts`. One case per route and per variant that
// changes who is allowed: a public project (every role belongs to its team), a project of the private team only (the owner
// and the member belong to it), a mixed project (the public team with the owner only, and the private team: the admin sees
// it through the first, so reads it and cannot edit it, and the guest sees neither).
import type { EndpointCase, Ids } from './endpoints.ts';

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;

type Rule = Pick<EndpointCase, 'minRole' | 'alsoAllowed'>;
type ProjectKey = 'projectId' | 'privateOnlyProjectId' | 'mixedProjectId';

export const PROJECT_VARIANTS: readonly {
  key: ProjectKey;
  label: string;
  /** Who reads the project, its milestones, updates and documents. */
  see: Rule;
  /** Who changes it, its milestones and members, and posts updates. */
  edit: Rule;
}[] = [
  {
    key: 'projectId',
    label: 'public project',
    see: { minRole: 'guest' },
    edit: { minRole: 'member' },
  },
  {
    key: 'privateOnlyProjectId',
    label: 'private-only project',
    see: { minRole: 'owner', alsoAllowed: ['member'] },
    edit: { minRole: 'owner', alsoAllowed: ['member'] },
  },
  {
    key: 'mixedProjectId',
    label: 'mixed project',
    see: { minRole: 'member' },
    edit: { minRole: 'owner', alsoAllowed: ['member'] },
  },
];

const projectPath = (ids: Ids, key: ProjectKey) => `${api(ids)}/projects/${ids[key]}`;

export const PROJECT_ENDPOINTS: EndpointCase[] = [
  {
    name: 'projects: list',
    method: 'GET',
    path: (ids) => `${api(ids)}/projects`,
    minRole: 'guest',
  },
  {
    name: 'projects: create (public team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/projects`,
    body: (ids: Ids) => ({ name: `Project ${ids.uid}`, teamIds: [ids.teamId] }),
    headers: (ids) => ({ 'idempotency-key': `project-${ids.uid}` }),
    minRole: 'member',
  },
  {
    name: 'projects: create (private team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/projects`,
    body: (ids: Ids) => ({ name: `Project ${ids.uid}`, teamIds: [ids.privateTeamId] }),
    minRole: 'owner',
    alsoAllowed: ['member'],
  },

  ...PROJECT_VARIANTS.flatMap(({ key, label, see, edit }): EndpointCase[] => [
    {
      name: `projects: get (${label})`,
      method: 'GET',
      path: (ids) => projectPath(ids, key),
      ...see,
    },
    {
      name: `projects: update (${label})`,
      method: 'PATCH',
      path: (ids) => projectPath(ids, key),
      body: { name: 'Renamed project' },
      ...edit,
    },
    {
      name: `projects: archive (${label})`,
      method: 'POST',
      path: (ids) => `${projectPath(ids, key)}/archive`,
      ...edit,
    },
    {
      name: `projects: unarchive (${label})`,
      method: 'POST',
      path: (ids) => `${projectPath(ids, key)}/unarchive`,
      ...edit,
    },
    {
      name: `projects: add team (${label})`,
      method: 'PUT',
      path: (ids) => `${projectPath(ids, key)}/teams/${ids.ownerOnlyTeamId}`,
      ...edit,
    },
    {
      name: `projects: set members (${label})`,
      method: 'PUT',
      path: (ids) => `${projectPath(ids, key)}/members`,
      body: { memberIds: [] },
      ...edit,
    },
    {
      name: `milestones: list (${label})`,
      method: 'GET',
      path: (ids) => `${projectPath(ids, key)}/milestones`,
      ...see,
    },
    {
      name: `milestones: create (${label})`,
      method: 'POST',
      path: (ids) => `${projectPath(ids, key)}/milestones`,
      body: (ids: Ids) => ({ name: `Milestone ${ids.uid}` }),
      ...edit,
    },
    {
      name: `milestones: reorder (${label})`,
      method: 'PUT',
      path: (ids) => `${projectPath(ids, key)}/milestones/order`,
      body: { milestoneIds: [] },
      ...edit,
    },
    {
      name: `project updates: list (${label})`,
      method: 'GET',
      path: (ids) => `${projectPath(ids, key)}/updates`,
      ...see,
    },
    {
      name: `project updates: post (${label})`,
      method: 'POST',
      path: (ids) => `${projectPath(ids, key)}/updates`,
      body: { health: 'on_track', body: 'On track' },
      ...edit,
    },
    {
      name: `project documents: list (${label})`,
      method: 'GET',
      path: (ids) => `${projectPath(ids, key)}/documents`,
      ...see,
    },
  ]),

  // Taking a team off a project: only the mixed project has two teams to spare (the others would lose their last one).
  {
    name: 'projects: remove team (mixed project)',
    method: 'DELETE',
    path: (ids) => `${projectPath(ids, 'mixedProjectId')}/teams/${ids.privateTeamId}`,
    minRole: 'owner',
    alsoAllowed: ['member'],
  },

  // A milestone of the public project, by its own id.
  {
    name: 'milestones: update',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/milestones/${ids.milestoneId}`,
    body: { name: 'Renamed milestone' },
    minRole: 'member',
  },
  {
    name: 'milestones: delete',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/milestones/${ids.milestoneId}`,
    minRole: 'member',
  },

  // Updates by id: only the author edits (the caller wrote `ownProjectUpdateId`, somebody else wrote `projectUpdateId`:
  // nobody edits it, the owner of the attempt included); the author or an owner or admin deletes.
  {
    name: "project updates: edit other's",
    method: 'PATCH',
    path: (ids) => `${api(ids)}/project-updates/${ids.projectUpdateId}`,
    body: { body: 'Edited' },
    minRole: 'none',
  },
  {
    name: 'project updates: edit own',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/project-updates/${ids.ownProjectUpdateId}`,
    body: { body: 'Edited' },
    minRole: 'member',
  },
  {
    name: "project updates: delete other's",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/project-updates/${ids.projectUpdateId}`,
    minRole: 'admin',
  },
  {
    name: 'project updates: delete own',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/project-updates/${ids.ownProjectUpdateId}`,
    minRole: 'guest',
  },

  // Initiatives: everybody but a guest reads; owners and admins create, and change every one; a member would change
  // the ones they own (the fixture's initiative belongs to the workspace owner).
  {
    name: 'initiatives: list',
    method: 'GET',
    path: (ids) => `${api(ids)}/initiatives`,
    minRole: 'member',
  },
  {
    name: 'initiatives: create',
    method: 'POST',
    path: (ids) => `${api(ids)}/initiatives`,
    body: (ids: Ids) => ({ name: `Initiative ${ids.uid}` }),
    minRole: 'admin',
  },
  {
    name: 'initiatives: get',
    method: 'GET',
    path: (ids) => `${api(ids)}/initiatives/${ids.initiativeId}`,
    minRole: 'member',
  },
  {
    name: 'initiatives: update',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/initiatives/${ids.initiativeId}`,
    body: { name: 'Renamed initiative' },
    minRole: 'admin',
  },
  {
    name: 'initiatives: set projects',
    method: 'PUT',
    path: (ids) => `${api(ids)}/initiatives/${ids.initiativeId}/projects`,
    body: { projectIds: [] },
    minRole: 'admin',
  },
  {
    name: 'initiatives: archive',
    method: 'POST',
    path: (ids) => `${api(ids)}/initiatives/${ids.initiativeId}/archive`,
    minRole: 'admin',
  },
  {
    name: 'initiatives: unarchive',
    method: 'POST',
    path: (ids) => `${api(ids)}/initiatives/${ids.initiativeId}/unarchive`,
    minRole: 'admin',
  },
];
