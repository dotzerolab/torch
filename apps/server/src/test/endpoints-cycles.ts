// The endpoint cases of cycles, spread into `ENDPOINTS` (`endpoints.ts`). Rows of the permission matrix:
// `permissions/http-rows-cycles.ts`. Reading follows the team; renaming and completing are for anybody who sees the team
// but a guest. The cycle of an attempt is running and has no end that matters here (the answer is `{ txid }`).
import type { EndpointCase, Ids } from './endpoints.ts';

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;

const SEE = { minRole: 'guest' } as const;
const SEE_PRIVATE = { minRole: 'owner', alsoAllowed: ['member'] } as const;
const MANAGE = { minRole: 'member' } as const;

export const CYCLE_ENDPOINTS: EndpointCase[] = [
  {
    name: 'cycles: list (public team)',
    method: 'GET',
    path: (ids) => `${api(ids)}/teams/${ids.teamId}/cycles`,
    ...SEE,
  },
  {
    name: 'cycles: list (private team)',
    method: 'GET',
    path: (ids) => `${api(ids)}/teams/${ids.privateTeamId}/cycles`,
    ...SEE_PRIVATE,
  },
  {
    name: 'cycles: list (public team with the owner only)',
    method: 'GET',
    path: (ids) => `${api(ids)}/teams/${ids.ownerOnlyTeamId}/cycles`,
    query: 'state=active',
    minRole: 'member',
  },
  {
    name: 'cycles: read (public team)',
    method: 'GET',
    path: (ids) => `${api(ids)}/cycles/${ids.cycleId}`,
    ...SEE,
  },
  {
    name: 'cycles: read (private team)',
    method: 'GET',
    path: (ids) => `${api(ids)}/cycles/${ids.privateCycleId}`,
    ...SEE_PRIVATE,
  },
  {
    name: 'cycles: rename (public team)',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/cycles/${ids.cycleId}`,
    body: { name: 'Spring' },
    ...MANAGE,
  },
  {
    name: 'cycles: rename (private team)',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/cycles/${ids.privateCycleId}`,
    body: { name: 'Spring' },
    ...SEE_PRIVATE,
  },
  {
    name: 'cycles: complete (public team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/cycles/${ids.cycleId}/complete`,
    ...MANAGE,
  },
  {
    name: 'cycles: complete (private team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/cycles/${ids.privateCycleId}/complete`,
    ...SEE_PRIVATE,
  },
];
