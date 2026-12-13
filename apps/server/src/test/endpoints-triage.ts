// The endpoint cases of the triage queue, spread into `ENDPOINTS` (`endpoints.ts`); their rows are in
// `permissions/http-rows-triage.ts`. Every action takes an issue of its own that sits in a triage state and is new for the
// attempt, so the call that succeeds is the first one that touches it.
import type { EndpointCase, Ids } from './endpoints.ts';

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;

const accept = (key: 'triageIssueId' | 'privateTriageIssueId' | 'ownerOnlyTriageIssueId') => ({
  method: 'POST',
  path: (ids: Ids) => `${api(ids)}/issues/${ids[key]}/triage`,
  body: () => ({ action: 'accept' }),
});

export const TRIAGE_ENDPOINTS: EndpointCase[] = [
  {
    name: 'triage: accept',
    ...accept('triageIssueId'),
    // Anybody but a guest who sees the team: the guest is in the team and still gets 403.
    minRole: 'member',
  },
  {
    name: 'triage: accept (private team)',
    ...accept('privateTriageIssueId'),
    // The owner and the member belong to the team; the admin and the guest do not see it.
    minRole: 'owner',
    alsoAllowed: ['member'],
  },
  {
    name: 'triage: accept (owner-only team)',
    ...accept('ownerOnlyTriageIssueId'),
    // A public team the admin and the member see without belonging to it; the guest does not see it.
    minRole: 'member',
  },
  {
    name: 'triage: decline',
    method: 'POST',
    path: (ids) => `${api(ids)}/issues/${ids.triageIssueId}/triage`,
    body: (ids: Ids) => ({ action: 'decline', comment: `Declined ${ids.uid}` }),
    minRole: 'member',
  },
  {
    name: 'triage: mark duplicate',
    method: 'POST',
    path: (ids) => `${api(ids)}/issues/${ids.triageIssueId}/triage`,
    body: (ids: Ids) => ({ action: 'duplicate', duplicateOfIssueId: ids.issueId }),
    minRole: 'member',
  },
  {
    name: 'triage: counts',
    method: 'GET',
    path: (ids) => `${api(ids)}/triage/counts`,
    // A guest has no queue to work: the answer is an empty list, not a refusal.
    minRole: 'guest',
  },
];
