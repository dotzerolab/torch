// The registry: every operation of /api/v1, once. Hono routes (`mountOperations`) and the OpenAPI document
// (`buildOpenApi`) are both made from this list, so a route that is not here does not exist and a route that is here
// is in the document. `registry.test.ts` compares it with the routes the app registers; `V1_ENDPOINTS` (endpoints.ts)
// holds the permission row of each, and `coverage.test.ts` fails when one is missing.
import { member, serviceToken, team } from '@torch/shared/db/schema';
import type { IssueCreateInput, IssueUpdateInput } from '@torch/shared/mutations/issue';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import { readEvents } from '../events/read.ts';
import { createIssue } from '../issues/create-issue.ts';
import { getIssue } from '../issues/get-issue.ts';
import { listIssues } from '../issues/list.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { listLabels } from '../labels/service.ts';
import { lookupMemberByEmail } from '../members/lookup.ts';
import { listVisibleTeams } from '../teams/visible.ts';
import { listWorkflowStates } from '../workflow/service.ts';
import { v1Error } from './envelope.ts';
import { shapeFeed, V1_EVENT_TYPES } from './feed.ts';
import { toV1Issue, v1IssueCreateInput, v1IssueUpdateInput } from './issue-view.ts';
import { failure, honoPath, type Operation, respond } from './operation.ts';
import {
  eventPageSchema,
  eventsQuery,
  issueEnvelope,
  issueListQuery,
  issueListSchema,
  labelListQuery,
  labelListSchema,
  memberListSchema,
  memberLookupQuery,
  meSchema,
  teamListSchema,
  workflowStateListSchema,
  workflowStatesQuery,
} from './schemas.ts';

export { honoPath, type Operation };

/** Who the token is: the account, the teams it is listed in and the token itself. Never the hash. */
const getMe: Operation = {
  id: 'getMe',
  method: 'get',
  path: '/me',
  summary: 'Who the token is: its account, its teams and its rate limit',
  success: { status: 200, body: meSchema },
  errors: [],
  handler: async ({ orm, caller }) => {
    const { actor, accountId, tokenId, rateLimitPerMinute } = caller;
    const teamIds = [...actor.teamIds];
    const [[account], teams, [token]] = await Promise.all([
      orm
        .select({ id: member.id, name: member.name, handle: member.handle })
        .from(member)
        .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, accountId))),
      teamIds.length === 0
        ? Promise.resolve([])
        : orm
            .select({ id: team.id, key: team.key, name: team.name, private: team.private })
            .from(team)
            .where(and(eq(team.workspaceId, actor.workspaceId), inArray(team.id, teamIds)))
            .orderBy(asc(team.key)),
      orm
        .select({ id: serviceToken.id, name: serviceToken.name })
        .from(serviceToken)
        .where(eq(serviceToken.id, tokenId)),
    ]);
    if (!account || !token) return v1Error('unauthenticated', 401);
    return respond(200, {
      account,
      workspaceId: actor.workspaceId,
      teams,
      token: { id: token.id, name: token.name, rateLimitPerMinute },
    });
  },
};

const ISSUE_PARAM = 'The issue: its id (a UUID) or its identifier, such as ENG-12.';

const createIssueOperation: Operation = {
  id: 'createIssue',
  method: 'post',
  path: '/issues',
  summary: 'Create an issue with all its fields in one call',
  request: { body: v1IssueCreateInput, idempotent: true },
  success: { status: 201, body: issueEnvelope },
  errors: [
    'forbidden',
    'not_found',
    'invalid_reference',
    'external_ref_exists',
    'team_moving',
    'idempotency_key_reused',
  ],
  handler: async ({ orm, caller, body, idempotencyKey }) => {
    const result = await createIssue(orm, caller.actor, body as IssueCreateInput, {
      idempotencyKey,
    });
    if (!result.ok) return failure(result.error);
    return respond(201, { issue: toV1Issue(result.body.issue) }, result.replayed);
  },
};

const listIssuesOperation: Operation = {
  id: 'listIssues',
  method: 'get',
  path: '/issues',
  summary: 'Search the issues of the token’s teams, oldest change first',
  request: { query: issueListQuery },
  success: { status: 200, body: issueListSchema },
  errors: ['not_found'],
  handler: async ({ orm, caller, query }) => {
    const q = query as z.output<typeof issueListQuery>;
    const result = await listIssues(orm, caller.actor, {
      teamId: q.teamId,
      externalRef: q.externalRef,
      updatedAfter: q.updatedAfter,
      includeArchived: q.includeArchived === true,
      includeDescription: q.include === 'description',
      limit: q.limit,
      cursor: q.cursor,
    });
    return result.ok
      ? respond(200, {
          issues: result.value.issues.map(toV1Issue),
          nextCursor: result.value.nextCursor,
        })
      : failure(result);
  },
};

const getIssueOperation: Operation = {
  id: 'getIssue',
  method: 'get',
  path: '/issues/{issue}',
  summary: 'Read one issue, with its description',
  params: { issue: ISSUE_PARAM },
  success: { status: 200, body: issueEnvelope },
  errors: ['not_found'],
  handler: async ({ orm, caller, params }) => {
    const found = await getIssue(orm, caller.actor, params.issue ?? '');
    return found.ok ? respond(200, { issue: toV1Issue(found.value) }) : failure(found);
  },
};

const updateIssueOperation: Operation = {
  id: 'updateIssue',
  method: 'patch',
  path: '/issues/{issue}',
  summary: 'Change fields of an issue the account created',
  params: { issue: ISSUE_PARAM },
  request: { body: v1IssueUpdateInput, idempotent: true },
  success: { status: 200, body: issueEnvelope },
  errors: [
    'forbidden',
    'not_found',
    'issue_archived',
    'invalid_state',
    'invalid_assignee',
    'invalid_reference',
    'parent_cycle',
    'idempotency_key_reused',
  ],
  handler: async ({ orm, caller, params, body, idempotencyKey }) => {
    // The reference may be an identifier: it is resolved (and hidden issues refused) before anything is written.
    const target = await getIssue(orm, caller.actor, params.issue ?? '');
    if (!target.ok) return failure(target);
    const result = await updateIssue(orm, caller.actor, target.value.id, body as IssueUpdateInput, {
      idempotencyKey,
    });
    if (!result.ok) return failure(result);
    // The answer is the issue as it is after the commit, also for a replay.
    const after = await getIssue(orm, caller.actor, target.value.id);
    if (!after.ok) return failure(after);
    return respond(200, { issue: toV1Issue(after.value) }, result.replayed === true);
  },
};

const listTeamsOperation: Operation = {
  id: 'listTeams',
  method: 'get',
  path: '/teams',
  summary: 'The teams the token can see',
  success: { status: 200, body: teamListSchema },
  errors: [],
  handler: async ({ orm, caller }) => {
    const result = await listVisibleTeams(orm, caller.actor);
    return result.ok ? respond(200, { teams: result.value }) : failure(result);
  },
};

const listWorkflowStatesOperation: Operation = {
  id: 'listWorkflowStates',
  method: 'get',
  path: '/teams/{teamId}/workflow-states',
  summary: 'The workflow states of a team, in workflow order',
  params: { teamId: 'The team: its id (a UUID).' },
  request: { query: workflowStatesQuery },
  success: { status: 200, body: workflowStateListSchema },
  errors: ['not_found'],
  handler: async ({ orm, caller, params, query }) => {
    const q = query as z.output<typeof workflowStatesQuery>;
    const result = await listWorkflowStates(orm, caller.actor, params.teamId ?? '', {
      includeArchived: q.includeArchived === true,
    });
    return result.ok ? respond(200, { states: result.value }) : failure(result);
  },
};

const listLabelsOperation: Operation = {
  id: 'listLabels',
  method: 'get',
  path: '/labels',
  summary: 'The labels of the workspace and of the token’s teams',
  request: { query: labelListQuery },
  success: { status: 200, body: labelListSchema },
  errors: ['not_found'],
  handler: async ({ orm, caller, query }) => {
    const q = query as z.output<typeof labelListQuery>;
    const result = await listLabels(orm, caller.actor, {
      teamId: q.teamId,
      includeArchived: q.includeArchived === true,
    });
    return result.ok ? respond(200, { labels: result.value }) : failure(result);
  },
};

const findMemberOperation: Operation = {
  id: 'findMember',
  method: 'get',
  path: '/members',
  summary: 'Find a person of the token’s teams by their exact email address',
  request: { query: memberLookupQuery },
  success: { status: 200, body: memberListSchema },
  errors: [],
  handler: async ({ orm, caller, query }) => {
    const q = query as z.output<typeof memberLookupQuery>;
    const result = await lookupMemberByEmail(orm, caller.actor, q.email);
    return result.ok ? respond(200, { members: result.value }) : failure(result);
  },
};

const listEventsOperation: Operation = {
  id: 'listEvents',
  method: 'get',
  path: '/events',
  summary: 'The event feed: what changed in the token’s teams, in the order it was committed',
  request: { query: eventsQuery },
  success: { status: 200, body: eventPageSchema },
  errors: ['not_found', 'cursor_expired'],
  handler: async ({ orm, caller, query }) => {
    const q = query as z.output<typeof eventsQuery>;
    const result = await readEvents(orm, caller.actor, {
      after: q.after,
      limit: q.limit,
      // Only the types of v1, also when the caller names none.
      types: [...new Set(q.types ?? V1_EVENT_TYPES)],
      teamId: q.teamId,
      shape: shapeFeed,
    });
    return result.ok ? respond(200, result.value) : failure(result);
  },
};

export const V1_OPERATIONS: readonly Operation[] = [
  getMe,
  listTeamsOperation,
  listWorkflowStatesOperation,
  listLabelsOperation,
  findMemberOperation,
  listEventsOperation,
  createIssueOperation,
  listIssuesOperation,
  getIssueOperation,
  updateIssueOperation,
];
