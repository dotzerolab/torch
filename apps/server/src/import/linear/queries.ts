// The documents we send to Linear, one per kind of object, and what to do with each page that comes back.
//
// Rules: every document is one `query` operation (nothing here can change data in Linear), has no fragments, and
// asks for `includeArchived: true`. Filters travel as variables so that one document serves every team.
// Reading everything on every run is deliberate: `updatedAt` does not move for every change.
import type { StagedKind } from '@torch/shared/import-access';
import { z } from 'zod';
import {
  type LinearNode,
  linearAttachment,
  linearComment,
  linearCustomView,
  linearCycle,
  linearDocument,
  linearInitiative,
  linearInitiativeToProject,
  linearInitiativeUpdate,
  linearIssue,
  linearIssueLabel,
  linearIssueRelation,
  linearMilestone,
  linearProject,
  linearProjectUpdate,
  linearTeam,
  linearTeamMembership,
  linearTemplate,
  linearUser,
  linearWorkflowState,
} from './types.ts';

export type StagedItem = {
  kind: StagedKind;
  externalId: string;
  teamExternalId: string | null;
  parentExternalId: string | null;
  payload: unknown;
};

export const QUERY_NAMES = [
  'viewer',
  'inspect',
  'users',
  'teams',
  'teamMemberships',
  'workflowStates',
  'issueLabels',
  'cycles',
  'projects',
  'projectMilestones',
  'projectUpdates',
  'initiatives',
  'initiativeUpdates',
  'initiativeToProjects',
  'documents',
  'issues',
  'issueSubscribers',
  'issueRelations',
  'issueComments',
  'descriptionComments',
  'projectComments',
  'projectUpdateComments',
  'documentComments',
  'initiativeComments',
  'initiativeUpdateComments',
  'attachments',
  'customViews',
  'templates',
] as const;
export type QueryName = (typeof QUERY_NAMES)[number];

/** What a query may be scoped by. Unused members are ignored by the queries that do not need them. */
export type QueryOptions = {
  /** One Linear team id; `null` means "no team" (workspace-level objects) for the queries that support it. */
  teamId?: string | null;
  /** All chosen team ids, for the queries that filter by a set of teams. */
  teamIds?: readonly string[];
  /** One issue id (the follow-up of an issue with many subscribers). */
  issueId?: string;
};

export type ParsedPage = { items: StagedItem[]; endCursor: string | null; hasNextPage: boolean };

export type QueryDefinition = {
  document: string;
  /** 0 = the query has no `first` and no `after`. */
  pageSize: number;
  variables(options: QueryOptions): Record<string, unknown>;
  parse(data: unknown): ParsedPage;
};

// ---------------------------------------------------------------- field lists (shared text, not fragments)

const USER_FIELDS =
  'id name displayName email active admin owner guest app description title timezone createdAt updatedAt archivedAt';
const ACTOR_FIELDS = 'botActor { id name type subType userDisplayName }';
const EXTERNAL_USER_FIELDS = 'externalUser { id name displayName email }';

const TEAM_FIELDS = `id key name displayName description icon color timezone visibility private retiredAt createdAt updatedAt archivedAt
  parent { id }
  cyclesEnabled cycleDuration cycleCooldownTime cycleStartDay upcomingCycleCount
  issueEstimationType issueEstimationAllowZero issueEstimationExtended defaultIssueEstimate
  inheritWorkflowStatuses inheritIssueEstimation triageEnabled
  issueCount(includeArchived: true)`;

const STATE_FIELDS = `id name type color position description createdAt updatedAt archivedAt
  team { id } inheritedFrom { id }`;

const LABEL_FIELDS = `id name color description isGroup groupType createdAt updatedAt archivedAt
  team { id } parent { id } inheritedFrom { id } creator { id }`;

const CYCLE_FIELDS = `id number name description startsAt endsAt completedAt createdAt updatedAt archivedAt
  team { id } inheritedFrom { id }
  issueCountHistory completedIssueCountHistory scopeHistory completedScopeHistory inProgressScopeHistory`;

const PROJECT_FIELDS = `id name description content icon color slugId url priority sortOrder
  startDate targetDate startedAt completedAt canceledAt createdAt updatedAt archivedAt trashed
  creator { id } lead { id }
  status { id name type }
  teams(first: 20) { nodes { id } }
  members(first: 50, includeDisabled: true) { nodes { id } }
  externalLinks(first: 20) { nodes { id label url sortOrder createdAt } }`;

const MILESTONE_FIELDS = `id name description status sortOrder targetDate createdAt updatedAt archivedAt
  project { id } documentContent { content }`;

const PROJECT_UPDATE_FIELDS = `id body health url createdAt updatedAt editedAt archivedAt
  user { id } project { id }`;

const INITIATIVE_FIELDS = `id name description content icon color slugId url status visibility priority sortOrder
  startedAt completedAt targetDate createdAt updatedAt archivedAt trashed
  creator { id } owner { id } parentInitiative { id } leadTeam { id }
  links(first: 20) { nodes { id label url sortOrder createdAt } }`;

const INITIATIVE_UPDATE_FIELDS = `id body health url createdAt updatedAt editedAt archivedAt
  user { id } initiative { id }`;

const DOCUMENT_FIELDS = `id title content icon color slugId url sortOrder trashed isWorkspaceLevel
  createdAt updatedAt archivedAt hiddenAt
  creator { id } updatedBy { id } personalUser { id }
  team { id } project { id } initiative { id } cycle { id } parentDocument { id }
  issue { id team { id } }`;

const ISSUE_FIELDS = `id identifier number title description priority estimate sortOrder url trashed
  dueDate createdAt updatedAt archivedAt startedAt completedAt canceledAt autoArchivedAt autoClosedAt
  previousIdentifiers labelIds
  team { id } state { id } assignee { id } creator { id } delegate { id }
  parent { id } project { id } projectMilestone { id } cycle { id }
  ${ACTOR_FIELDS}
  externalUserCreator { id name displayName email }
  sharedAccess { isShared }
  subscribers(first: 20, includeDisabled: true) { nodes { id } pageInfo { hasNextPage endCursor } }
  stateHistory(last: 20) { nodes { id stateId startedAt endedAt } }`;

const RELATION_FIELDS = `id type createdAt updatedAt archivedAt
  issue { id team { id } } relatedIssue { id team { id } }`;

const COMMENT_FIELDS = `id body createdAt updatedAt editedAt archivedAt resolvedAt quotedText url
  user { id } ${ACTOR_FIELDS} ${EXTERNAL_USER_FIELDS}
  parent { id } resolvingUser { id } resolvingComment { id }
  issue { id team { id } } project { id } projectUpdate { id } initiative { id } initiativeUpdate { id }
  documentContent { id issue { id team { id } } document { id team { id } } }
  reactions { id emoji user { id } externalUser { id name } createdAt }`;

const ATTACHMENT_FIELDS = `id title subtitle url sourceType createdAt updatedAt archivedAt
  creator { id } externalUserCreator { id name displayName email }
  issue { id team { id } }`;

const VIEW_FIELDS = `id name description color icon modelName shared slugId
  filterData projectFilterData initiativeFilterData
  createdAt updatedAt archivedAt
  team { id } owner { id } creator { id }`;

const TEMPLATE_FIELDS = `id name type description content templateData sortOrder
  createdAt updatedAt archivedAt
  team { id } creator { id }`;

// ---------------------------------------------------------------- document builders

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';

function listing(
  name: string,
  root: string,
  args: string,
  fields: string,
  filterType: string | null,
): string {
  const filterVar = filterType ? `, $filter: ${filterType}` : '';
  const filterArg = filterType ? ', filter: $filter' : '';
  return `query ${name}($first: Int, $after: String${filterVar}) {
  ${root}(first: $first, after: $after, includeArchived: true${filterArg}${args}) {
    nodes { ${fields} }
    ${PAGE_INFO}
  }
}`;
}

// ---------------------------------------------------------------- how a page becomes staged items

type Mapper<T> = (node: T) => Omit<StagedItem, 'payload'> & { payload?: unknown };

const connectionShape = z.looseObject({
  nodes: z.array(z.unknown()),
  pageInfo: z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
});

function readConnection(
  data: unknown,
  root: string,
): { nodes: unknown[]; endCursor: string | null; hasNextPage: boolean } {
  const holder = z.looseObject({ [root]: connectionShape }).parse(data);
  const connection = holder[root] as z.infer<typeof connectionShape>;
  return {
    nodes: connection.nodes,
    endCursor: connection.pageInfo.endCursor,
    hasNextPage: connection.pageInfo.hasNextPage,
  };
}

function pager<S extends z.ZodType<LinearNode>>(
  root: string,
  schema: S,
  map: Mapper<z.infer<S>>,
): (data: unknown) => ParsedPage {
  return (data) => {
    const { nodes, endCursor, hasNextPage } = readConnection(data, root);
    const items = nodes.map((raw) => {
      const node = schema.parse(raw);
      const mapped = map(node);
      return { ...mapped, payload: mapped.payload ?? node } satisfies StagedItem;
    });
    return { items, endCursor, hasNextPage };
  };
}

const idOf = (value: { id: string } | null | undefined): string | null => value?.id ?? null;

function teamFilter(options: QueryOptions): { team: { id: { eq: string } } } {
  if (!options.teamId) throw new Error('teamId is required');
  return { team: { id: { eq: options.teamId } } };
}

function teamSet(options: QueryOptions): { some: { id: { in: string[] } } } {
  return { some: { id: { in: [...(options.teamIds ?? [])] } } };
}

// ---------------------------------------------------------------- the definitions

const VIEWER = `query Viewer {
  viewer { ${USER_FIELDS} }
  organization { id name urlKey previousUrlKeys userCount createdIssueCount }
}`;

const INSPECT = `query Inspect($first: Int, $after: String) {
  viewer { id name email admin owner }
  organization { id name urlKey previousUrlKeys }
  teams(first: $first, after: $after) {
    nodes {
      id key name visibility retiredAt
      issueCount(includeArchived: true)
      members(first: 250) { nodes { id } }
    }
    ${PAGE_INFO}
  }
}`;

const TEMPLATES = `query Templates { templates { ${TEMPLATE_FIELDS} } }`;

export const QUERIES: Record<QueryName, QueryDefinition> = {
  viewer: {
    document: VIEWER,
    pageSize: 0,
    variables: () => ({}),
    // The answer is read by `readViewer`; nothing of it is staged.
    parse: () => ({ items: [], endCursor: null, hasNextPage: false }),
  },
  inspect: {
    document: INSPECT,
    pageSize: 10,
    variables: () => ({}),
    // Read by `inspectKey`; nothing of it is staged.
    parse: (data) => {
      const { endCursor, hasNextPage } = readConnection(data, 'teams');
      return { items: [], endCursor, hasNextPage };
    },
  },
  users: {
    document: listing('Users', 'users', ', includeDisabled: true', USER_FIELDS, null),
    pageSize: 100,
    variables: () => ({}),
    parse: pager('users', linearUser, (user) => ({
      kind: 'user',
      externalId: user.id,
      teamExternalId: null,
      parentExternalId: null,
    })),
  },
  teams: {
    document: listing('Teams', 'teams', '', TEAM_FIELDS, null),
    pageSize: 50,
    variables: () => ({}),
    parse: pager('teams', linearTeam, (team) => ({
      kind: 'team',
      externalId: team.id,
      teamExternalId: team.id,
      parentExternalId: idOf(team.parent),
    })),
  },
  teamMemberships: {
    document: listing(
      'TeamMemberships',
      'teamMemberships',
      '',
      'id owner createdAt updatedAt archivedAt user { id } team { id }',
      null,
    ),
    pageSize: 250,
    variables: () => ({}),
    parse: pager('teamMemberships', linearTeamMembership, (membership) => ({
      kind: 'membership',
      externalId: membership.id,
      teamExternalId: idOf(membership.team),
      parentExternalId: idOf(membership.user),
    })),
  },
  workflowStates: {
    document: listing('WorkflowStates', 'workflowStates', '', STATE_FIELDS, 'WorkflowStateFilter'),
    pageSize: 100,
    variables: (options) => ({ filter: teamFilter(options) }),
    parse: pager('workflowStates', linearWorkflowState, (state) => ({
      kind: 'state',
      externalId: state.id,
      teamExternalId: idOf(state.team),
      parentExternalId: null,
    })),
  },
  issueLabels: {
    document: listing('IssueLabels', 'issueLabels', '', LABEL_FIELDS, 'IssueLabelFilter'),
    pageSize: 100,
    // `teamId: null` asks for the labels of the whole workspace.
    variables: (options) => ({
      filter: options.teamId ? { team: { id: { eq: options.teamId } } } : { team: { null: true } },
    }),
    parse: pager('issueLabels', linearIssueLabel, (label) => ({
      kind: 'label',
      externalId: label.id,
      teamExternalId: idOf(label.team),
      parentExternalId: idOf(label.parent),
    })),
  },
  cycles: {
    document: listing('Cycles', 'cycles', '', CYCLE_FIELDS, 'CycleFilter'),
    pageSize: 100,
    variables: (options) => ({ filter: teamFilter(options) }),
    parse: pager('cycles', linearCycle, (cycle) => ({
      kind: 'cycle',
      externalId: cycle.id,
      teamExternalId: idOf(cycle.team),
      parentExternalId: null,
    })),
  },
  projects: {
    document: listing('Projects', 'projects', '', PROJECT_FIELDS, 'ProjectFilter'),
    pageSize: 25,
    variables: (options) => ({ filter: { accessibleTeams: teamSet(options) } }),
    parse: pager('projects', linearProject, (project) => ({
      kind: 'project',
      externalId: project.id,
      teamExternalId: null,
      parentExternalId: null,
    })),
  },
  projectMilestones: {
    document: listing(
      'ProjectMilestones',
      'projectMilestones',
      '',
      MILESTONE_FIELDS,
      'ProjectMilestoneFilter',
    ),
    pageSize: 100,
    variables: (options) => ({ filter: { project: { accessibleTeams: teamSet(options) } } }),
    parse: pager('projectMilestones', linearMilestone, (milestone) => ({
      kind: 'milestone',
      externalId: milestone.id,
      teamExternalId: null,
      parentExternalId: idOf(milestone.project),
    })),
  },
  projectUpdates: {
    document: listing(
      'ProjectUpdates',
      'projectUpdates',
      '',
      PROJECT_UPDATE_FIELDS,
      'ProjectUpdateFilter',
    ),
    pageSize: 50,
    variables: (options) => ({ filter: { project: { accessibleTeams: teamSet(options) } } }),
    parse: pager('projectUpdates', linearProjectUpdate, (update) => ({
      kind: 'project_update',
      externalId: update.id,
      teamExternalId: null,
      parentExternalId: idOf(update.project),
    })),
  },
  initiatives: {
    document: listing('Initiatives', 'initiatives', '', INITIATIVE_FIELDS, null),
    pageSize: 25,
    variables: () => ({}),
    parse: pager('initiatives', linearInitiative, (initiative) => ({
      kind: 'initiative',
      externalId: initiative.id,
      teamExternalId: idOf(initiative.leadTeam),
      parentExternalId: idOf(initiative.parentInitiative),
    })),
  },
  initiativeUpdates: {
    document: listing('InitiativeUpdates', 'initiativeUpdates', '', INITIATIVE_UPDATE_FIELDS, null),
    pageSize: 50,
    variables: () => ({}),
    parse: pager('initiativeUpdates', linearInitiativeUpdate, (update) => ({
      kind: 'initiative_update',
      externalId: update.id,
      teamExternalId: null,
      parentExternalId: idOf(update.initiative),
    })),
  },
  initiativeToProjects: {
    document: listing(
      'InitiativeToProjects',
      'initiativeToProjects',
      '',
      'id sortOrder createdAt updatedAt archivedAt initiative { id } project { id }',
      null,
    ),
    pageSize: 250,
    variables: () => ({}),
    parse: pager('initiativeToProjects', linearInitiativeToProject, (join) => ({
      kind: 'initiative_project',
      externalId: join.id,
      teamExternalId: null,
      parentExternalId: idOf(join.initiative),
    })),
  },
  documents: {
    document: listing('Documents', 'documents', '', DOCUMENT_FIELDS, null),
    pageSize: 25,
    variables: () => ({}),
    parse: pager('documents', linearDocument, (document) => ({
      kind: 'document',
      externalId: document.id,
      teamExternalId: idOf(document.team) ?? idOf(document.issue?.team),
      parentExternalId: idOf(document.project) ?? idOf(document.initiative) ?? idOf(document.issue),
    })),
  },
  issues: {
    document: listing('Issues', 'issues', '', ISSUE_FIELDS, 'IssueFilter'),
    pageSize: 100,
    variables: (options) => ({ filter: teamFilter(options) }),
    parse: pager('issues', linearIssue, (issue) => ({
      kind: 'issue',
      externalId: issue.id,
      teamExternalId: idOf(issue.team),
      parentExternalId: idOf(issue.parent),
    })),
  },
  issueSubscribers: {
    document: `query IssueSubscribers($issueId: String!, $first: Int, $after: String) {
  issue(id: $issueId) {
    subscribers(first: $first, after: $after, includeDisabled: true) {
      nodes { id }
      ${PAGE_INFO}
    }
  }
}`,
    pageSize: 100,
    variables: (options) => {
      if (!options.issueId) throw new Error('issueId is required');
      return { issueId: options.issueId };
    },
    parse: (data) => {
      const holder = z
        .looseObject({ issue: z.looseObject({ subscribers: connectionShape }) })
        .parse(data);
      const connection = holder.issue.subscribers as z.infer<typeof connectionShape>;
      // Not staged as objects of their own: the caller adds the ids to the issue it asked about.
      return {
        items: connection.nodes.map((node) => {
          const user = z.looseObject({ id: z.string() }).parse(node);
          return {
            kind: 'user',
            externalId: user.id,
            teamExternalId: null,
            parentExternalId: null,
            payload: user,
          };
        }),
        endCursor: connection.pageInfo.endCursor,
        hasNextPage: connection.pageInfo.hasNextPage,
      };
    },
  },
  issueRelations: {
    document: listing('IssueRelations', 'issueRelations', '', RELATION_FIELDS, null),
    pageSize: 250,
    variables: () => ({}),
    parse: pager('issueRelations', linearIssueRelation, (relation) => ({
      kind: 'relation',
      externalId: relation.id,
      teamExternalId: idOf(relation.issue?.team),
      parentExternalId: idOf(relation.issue),
    })),
  },
  issueComments: commentQuery('IssueComments', (options) => ({
    issue: { team: { id: { eq: needTeam(options) } } },
  })),
  descriptionComments: commentQuery('DescriptionComments', (options) => ({
    documentContent: { issue: { team: { id: { eq: needTeam(options) } } } },
  })),
  projectComments: commentQuery('ProjectComments', (options) => ({
    project: { accessibleTeams: teamSet(options) },
  })),
  projectUpdateComments: commentQuery('ProjectUpdateComments', (options) => ({
    projectUpdate: { project: { accessibleTeams: teamSet(options) } },
  })),
  documentComments: commentQuery('DocumentComments', (options) => ({
    documentContent: {
      document: {
        or: [{ team: { id: { in: [...(options.teamIds ?? [])] } } }, { team: { null: true } }],
      },
    },
  })),
  initiativeComments: commentQuery('InitiativeComments', () => ({ initiative: { null: false } })),
  initiativeUpdateComments: commentQuery('InitiativeUpdateComments', () => ({
    initiativeUpdate: { null: false },
  })),
  attachments: {
    document: listing('Attachments', 'attachments', '', ATTACHMENT_FIELDS, null),
    pageSize: 250,
    variables: () => ({}),
    parse: pager('attachments', linearAttachment, (attachment) => ({
      kind: 'link',
      externalId: attachment.id,
      teamExternalId: idOf(attachment.issue?.team),
      parentExternalId: idOf(attachment.issue),
    })),
  },
  customViews: {
    document: listing('CustomViews', 'customViews', '', VIEW_FIELDS, null),
    pageSize: 50,
    variables: () => ({}),
    parse: pager('customViews', linearCustomView, (view) => ({
      kind: 'view',
      externalId: view.id,
      teamExternalId: idOf(view.team),
      parentExternalId: null,
    })),
  },
  templates: {
    document: TEMPLATES,
    pageSize: 0,
    variables: () => ({}),
    parse: (data) => {
      const holder = z.looseObject({ templates: z.array(z.unknown()) }).parse(data);
      return {
        items: holder.templates.map((raw) => {
          const template = linearTemplate.parse(raw);
          return {
            kind: 'template',
            externalId: template.id,
            teamExternalId: idOf(template.team),
            parentExternalId: null,
            payload: template,
          } satisfies StagedItem;
        }),
        endCursor: null,
        hasNextPage: false,
      };
    },
  },
};

function needTeam(options: QueryOptions): string {
  if (!options.teamId) throw new Error('teamId is required');
  return options.teamId;
}

/** A comment's `parentExternalId` is the object it is about; the thread parent stays in the payload. */
function commentQuery(
  operation: string,
  filter: (options: QueryOptions) => Record<string, unknown>,
): QueryDefinition {
  return {
    document: listing(operation, 'comments', '', COMMENT_FIELDS, 'CommentFilter'),
    pageSize: 100,
    variables: (options) => ({ filter: filter(options) }),
    parse: pager('comments', linearComment, (comment) => ({
      kind: 'comment',
      externalId: comment.id,
      teamExternalId:
        idOf(comment.issue?.team) ??
        idOf(comment.documentContent?.issue?.team) ??
        idOf(comment.documentContent?.document?.team),
      parentExternalId:
        idOf(comment.issue) ??
        idOf(comment.documentContent?.issue) ??
        idOf(comment.project) ??
        idOf(comment.projectUpdate) ??
        idOf(comment.documentContent?.document) ??
        idOf(comment.initiative) ??
        idOf(comment.initiativeUpdate),
    })),
  };
}

// ---------------------------------------------------------------- the reading order

export type ReadingStep = { query: QueryName; teamId?: string | null };

/**
 * The order in which a run reads, for the chosen teams. The index of a step is what a run saves as its position,
 * so the order must be the same every time it is built from the same team list.
 */
export function readingOrder(teamIds: readonly string[]): ReadingStep[] {
  const steps: ReadingStep[] = [
    { query: 'users' },
    { query: 'teams' },
    { query: 'teamMemberships' },
    { query: 'issueLabels', teamId: null },
  ];
  for (const teamId of teamIds) {
    steps.push(
      { query: 'workflowStates', teamId },
      { query: 'issueLabels', teamId },
      { query: 'cycles', teamId },
    );
  }
  steps.push(
    { query: 'projects' },
    { query: 'projectMilestones' },
    { query: 'projectUpdates' },
    { query: 'initiatives' },
    { query: 'initiativeUpdates' },
    { query: 'initiativeToProjects' },
  );
  for (const teamId of teamIds) steps.push({ query: 'issues', teamId });
  // Documents can belong to an issue, so they come after the issues.
  steps.push({ query: 'documents' }, { query: 'issueRelations' });
  for (const teamId of teamIds) {
    steps.push({ query: 'issueComments', teamId }, { query: 'descriptionComments', teamId });
  }
  steps.push(
    { query: 'projectComments' },
    { query: 'projectUpdateComments' },
    { query: 'documentComments' },
    { query: 'initiativeComments' },
    { query: 'initiativeUpdateComments' },
    { query: 'attachments' },
    { query: 'customViews' },
    { query: 'templates' },
  );
  return steps;
}
