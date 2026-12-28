// Issues, comments, labels and saved views. Plain data: the server binds a handler to each definition.
import { viewFilterSchema } from '@torch/shared/views';
import { z } from 'zod';
import { defineTool, type ToolDefinition } from '../define.ts';
import { pageInput, pageOutput } from '../page.ts';

const REF = 'An issue reference such as ENG-12.';
/** What a list of issues says about the descriptions `detail` adds. */
export const CUT_DESCRIPTIONS =
  'Long descriptions are cut and end with a mark: the more objects an answer holds, the shorter each long text. Read the whole one with issue_get, and before changing it: a text that carries the mark is not accepted back.';
const WRITE_NEW = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** A person as the caller may see them: the name is null for someone the caller cannot see. */
export const person = z.object({ id: z.string(), name: z.string().nullable() });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const today = day
  .optional()
  .describe(
    'The caller\'s date (YYYY-MM-DD), what "overdue" and "this week" are measured from. Default: today in UTC.',
  );
const detail = z
  .boolean()
  .optional()
  .describe('Add the description, labels, project, cycle and due date to each issue.');

const labelRef = z.object({ id: z.string(), name: z.string() });
const projectRef = z.object({ id: z.string(), name: z.string() });
const cycleRef = z.object({ id: z.string(), number: z.number(), name: z.string().nullable() });

/** An issue in a list: what is needed to pick one. `detail` adds the rest of the fields. */
export const compactIssue = z.object({
  ref: z.string(),
  id: z.string(),
  title: z.string(),
  state: z.string(),
  stateType: z.string(),
  priority: z.number(),
  assignee: person.nullable(),
  team: z.object({ key: z.string() }),
  updatedAt: z.string(),
  url: z.string(),
  description: z.string().optional(),
  labels: z.array(labelRef).optional(),
  project: projectRef.nullable().optional(),
  cycle: cycleRef.nullable().optional(),
  dueDate: day.nullable().optional(),
});

const comment = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  author: person,
  body: z.string(),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  deleted: z.boolean(),
  reactions: z.record(z.string(), z.number()),
});

/** One issue with everything on it. The same answer from issue_get and from the tools that change an issue. */
export const fullIssue = compactIssue.extend({
  description: z.string(),
  labels: z.array(labelRef),
  project: projectRef.nullable(),
  cycle: cycleRef.nullable(),
  milestone: z.object({ id: z.string(), name: z.string() }).nullable(),
  dueDate: day.nullable(),
  estimate: z.number().nullable(),
  creator: person,
  parent: z.object({ ref: z.string() }).nullable(),
  createdAt: z.string(),
  archivedAt: z.string().nullable(),
  relations: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      issue: z.object({ ref: z.string(), title: z.string() }).nullable(),
    }),
  ),
  links: z.array(z.object({ id: z.string(), url: z.string(), title: z.string().nullable() })),
  externalRefs: z.array(
    z.object({ source: z.string(), id: z.string(), url: z.string().nullable() }),
  ),
  comments: z.array(comment),
  commentsCursor: z.string().nullable(),
});

export const issueSearch = defineTool({
  name: 'issue_search',
  title: 'Search issues',
  description:
    'Find issues the person can see, newest change first. `q` searches titles, descriptions and identifiers; `filter` is the filter of a saved view (state, stateType, assignee, creator, priority, label, due, cycle, project, milestone, text; "me" and "none" are words in the lists). Archived issues are left out unless includeArchived is true. ' +
    CUT_DESCRIPTIONS,
  scope: 'read',
  hints: READ,
  input: z.object({
    q: z.string().trim().min(2).max(200).optional(),
    team: z.string().max(64).optional().describe('Only this team: its key, such as ENG.'),
    filter: viewFilterSchema.optional(),
    includeArchived: z.boolean().optional(),
    today,
    detail,
    ...pageInput,
  }),
  output: pageOutput(compactIssue),
});

export const issueGet = defineTool({
  name: 'issue_get',
  title: 'Read an issue',
  description: `One issue with its description, labels, relations, links and its first 20 comments, oldest first (pass commentsCursor back to read on). ${REF}`,
  scope: 'read',
  hints: READ,
  input: z.object({
    ref: z.string().max(64),
    commentsCursor: z.string().max(512).optional(),
  }),
  output: fullIssue,
});

const personRef = z
  .string()
  .max(320)
  .describe('"me", @handle, a member id, or (for owners and admins) an email address.');

export const issueCreate = defineTool({
  name: 'issue_create',
  title: 'Create an issue',
  description:
    'Create an issue in a team. The state is a state name of the team (default: the first backlog state); labels are names or ids; project and cycle are ids. Send the same idempotency_key to retry safely: the issue is made once.',
  scope: 'write',
  hints: WRITE_NEW,
  input: z.object({
    team: z.string().max(64).describe('The team key, such as ENG.'),
    title: z.string().trim().min(1).max(255),
    description: z.string().max(100_000).optional(),
    state: z.string().max(80).optional(),
    priority: z.number().int().min(0).max(4).optional(),
    assignee: personRef.optional(),
    labels: z.array(z.string().max(80)).max(50).optional(),
    project: z.string().max(64).optional(),
    cycle: z.string().max(64).optional(),
    dueDate: day.optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  }),
  output: fullIssue,
});

export const issueUpdate = defineTool({
  name: 'issue_update',
  title: 'Change an issue',
  description: `Change fields of an issue. A field that is left out stays as it is; null clears assignee, project, cycle and dueDate; labels replaces the whole list (an empty list removes them all). ${REF}`,
  scope: 'write',
  hints: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    ref: z.string().max(64),
    title: z.string().trim().min(1).max(255).optional(),
    description: z.string().max(100_000).optional(),
    state: z.string().max(80).optional(),
    priority: z.number().int().min(0).max(4).optional(),
    assignee: personRef.nullable().optional(),
    labels: z.array(z.string().max(80)).max(50).optional(),
    project: z.string().max(64).nullable().optional(),
    cycle: z.string().max(64).nullable().optional(),
    dueDate: day.nullable().optional(),
  }),
  output: fullIssue,
});

export const commentAdd = defineTool({
  name: 'comment_add',
  title: 'Comment on an issue',
  description: `Add a comment (Markdown) to an issue, or reply to a comment with parentId. Send the same idempotency_key to retry safely. ${REF}`,
  scope: 'write',
  hints: WRITE_NEW,
  input: z.object({
    ref: z.string().max(64),
    body: z.string().trim().min(1).max(20_000),
    parentId: z.string().max(64).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  }),
  output: z.object({ issue: z.object({ ref: z.string() }), comment }),
});

export const labelList = defineTool({
  name: 'label_list',
  title: 'List labels',
  description:
    'The labels the person can use: those of the workspace and those of the teams they can see. Not paged.',
  scope: 'read',
  hints: READ,
  input: z.object({
    team: z.string().max(64).optional().describe('Only the labels this team can use: its key.'),
  }),
  output: z.object({
    items: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        color: z.string(),
        team: z.object({ key: z.string() }).nullable(),
      }),
    ),
  }),
});

export const viewList = defineTool({
  name: 'view_list',
  title: 'List saved views',
  description:
    'The saved views the person can open: their own and the shared ones, of the teams they can see. Not paged.',
  scope: 'read',
  hints: READ,
  input: z.object({ team: z.string().max(64).optional().describe('Only this team: its key.') }),
  output: z.object({
    items: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        team: z.object({ key: z.string() }).nullable(),
        shared: z.boolean(),
      }),
    ),
  }),
});

export const viewRun = defineTool({
  name: 'view_run',
  title: 'Run a saved view',
  description:
    "The issues a saved view shows, with the view's filter and team, newest change first (the view's grouping and ordering are not applied). " +
    CUT_DESCRIPTIONS,
  scope: 'read',
  hints: READ,
  input: z.object({ view: z.string().max(64), today, detail, ...pageInput }),
  output: pageOutput(compactIssue),
});

export const issueTools: readonly ToolDefinition[] = [
  issueSearch,
  issueGet,
  issueCreate,
  issueUpdate,
  commentAdd,
  labelList,
  viewList,
  viewRun,
];
