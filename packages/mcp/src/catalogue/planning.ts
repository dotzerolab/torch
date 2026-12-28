// Projects, project updates and cycles. Plain data: the server binds a handler to each definition. A project is read
// through the teams the person sees, so a team they do not see is never named here: `teams` lists the visible ones only.
import { PROJECT_HEALTHS, PROJECT_STATUSES } from '@torch/shared/planning/projects';
import { z } from 'zod';
import { defineTool, type ToolDefinition } from '../define.ts';
import { LIST_TEXT_MAX } from '../list-text.ts';
import { pageInput, pageOutput } from '../page.ts';
import { CUT_DESCRIPTIONS, compactIssue, person } from './issues.ts';

const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const WRITE_NEW = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const teamKey = z.object({ key: z.string() });
const health = z.enum(PROJECT_HEALTHS);

/** A status update of a project; `deleted` marks a tombstone (its text is blank). */
export const projectUpdateOut = z.object({
  id: z.string(),
  health,
  body: z.string(),
  author: person.nullable(),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  deleted: z.boolean(),
});

/** A project in a list: what is needed to pick one. `detail` adds the summary and the latest update. */
export const compactProject = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(PROJECT_STATUSES),
  health: health.nullable(),
  lead: person.nullable(),
  targetDate: day.nullable(),
  /** The teams of the project that the person sees; the others are never named. */
  teams: z.array(teamKey),
  url: z.string(),
  summary: z.string().optional(),
  latestUpdate: projectUpdateOut.nullable().optional(),
});

const milestone = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  targetDate: day.nullable(),
  issues: z.number(),
  done: z.number(),
});

export const fullProject = compactProject.extend({
  summary: z.string(),
  content: z.string(),
  startDate: day.nullable(),
  members: z.array(person),
  /** Counted over the issues of the teams the person sees. */
  progress: z.object({
    issues: z.number(),
    done: z.number(),
    points: z.number(),
    donePoints: z.number(),
  }),
  canEdit: z.boolean(),
  milestones: z.array(milestone),
  /** The five latest, newest first. */
  updates: z.array(projectUpdateOut),
});

export const projectList = defineTool({
  name: 'project_list',
  title: 'List projects',
  description:
    'The projects the person can see, newest first. A project is seen through the teams the person sees, and only those teams are named. `team` limits the list to one team (its key), `status` to the given statuses; `detail` adds each summary and its latest status update. Archived projects are left out. ' +
    `A summary or an update longer than ${LIST_TEXT_MAX} characters is cut and ends with a mark: project_get has the whole text.`,
  scope: 'read',
  hints: READ,
  input: z.object({
    team: z
      .string()
      .max(64)
      .optional()
      .describe('Only the projects of this team: its key, such as ENG.'),
    status: z
      .array(z.enum(PROJECT_STATUSES))
      .max(PROJECT_STATUSES.length)
      .optional()
      .describe('Only projects in one of these statuses.'),
    detail: z
      .boolean()
      .optional()
      .describe('Add the summary and the latest status update to each project.'),
    ...pageInput,
  }),
  output: pageOutput(compactProject),
});

export const projectGet = defineTool({
  name: 'project_get',
  title: 'Read a project',
  description:
    'One project by id, with its text, progress, people, milestones and its five latest status updates.',
  scope: 'read',
  hints: READ,
  input: z.object({ project: z.string().max(64).describe('The project id.') }),
  output: fullProject,
});

export const projectUpdatePost = defineTool({
  name: 'project_update_post',
  title: 'Post a project update',
  description:
    'Post a status update (a health and a Markdown text) on a project; the health becomes the one of the project. Needs the right to edit the project: a person who does not see every team of it, and a guest, may not. Send the same idempotency_key to retry safely: the update is posted once.',
  scope: 'write',
  hints: WRITE_NEW,
  input: z.object({
    project: z.string().max(64).describe('The project id.'),
    health: health.describe('How the project stands: on_track, at_risk or off_track.'),
    body: z.string().max(20_000).describe('The update, in Markdown. May be empty.'),
    idempotency_key: z.string().max(128).min(1).optional(),
  }),
  output: z.object({ project: z.object({ id: z.string() }), update: projectUpdateOut }),
});

const progress = z.object({ total: z.number(), done: z.number() });
const cycleState = z.enum(['active', 'upcoming', 'completed']);

export const compactCycle = z.object({
  id: z.string(),
  number: z.number(),
  name: z.string().nullable(),
  state: cycleState,
  startsAt: z.string(),
  endsAt: z.string(),
  /** Issues in the cycle and how many of them are done (archived and canceled issues are not counted). */
  progress,
  url: z.string(),
});

export const cycleList = defineTool({
  name: 'cycle_list',
  title: 'List cycles',
  description:
    "The cycles of a team, oldest first: scope `current` (the one that is running, the default), `upcoming`, `past` (the latest 200 completed) or `all`. Not paged. `team` is the team's key.",
  scope: 'read',
  hints: READ,
  input: z.object({
    team: z.string().max(64).describe('The team key, such as ENG.'),
    scope: z.enum(['current', 'upcoming', 'past', 'all']).optional(),
  }),
  output: z.object({ items: z.array(compactCycle) }),
});

/** The most issues `cycle_get` lists. */
export const CYCLE_ISSUES_MAX = 250;

export const cycleGet = defineTool({
  name: 'cycle_get',
  title: 'Read a cycle',
  description: `One cycle by id with its numbers (scope, what was added, removed, completed and rolled over, issues by state type) and its issues, newest change first, at most ${CYCLE_ISSUES_MAX} (\`truncated\` is true when there are more; read the rest with issue_search and the cycle filter). \`detail\` adds each issue's description, labels, project and due date. ${CUT_DESCRIPTIONS}`,
  scope: 'read',
  hints: READ,
  input: z.object({
    cycle: z.string().max(64).describe('The cycle id.'),
    detail: z
      .boolean()
      .optional()
      .describe('Add the description, labels, project, cycle and due date to each issue.'),
  }),
  output: compactCycle.extend({
    team: teamKey,
    stats: z.object({
      unit: z.enum(['points', 'count']),
      scopeAtStart: z.number(),
      added: z.number(),
      removed: z.number(),
      completed: z.number(),
      remaining: z.number(),
      rolledOverIn: z.number(),
      rolledOverOut: z.number(),
      byState: z.array(z.object({ stateType: z.string(), count: z.number(), points: z.number() })),
    }),
    issues: z.array(compactIssue),
    truncated: z.boolean(),
  }),
});

const notification = z.object({
  id: z.string(),
  kind: z.string(),
  /** The title of the issue or of the handoff the notification is about; null when it is about neither. */
  title: z.string().nullable(),
  actor: person.nullable(),
  issue: z.object({ ref: z.string() }).optional(),
  handoff: z.object({ ref: z.string() }).optional(),
  createdAt: z.string(),
  readAt: z.string().nullable(),
});

export const inboxList = defineTool({
  name: 'inbox_list',
  title: 'List notifications',
  description:
    "The person's own notifications, newest first (by default only the unread ones; pass unreadOnly: false for all). Reading them never marks them as read: that stays in the app.",
  scope: 'read',
  hints: READ,
  input: z.object({
    unreadOnly: z.boolean().optional().describe('Only the unread ones. Default: true.'),
    ...pageInput,
  }),
  output: pageOutput(notification),
});

export const planningTools: readonly ToolDefinition[] = [
  projectList,
  projectGet,
  projectUpdatePost,
  cycleList,
  cycleGet,
  inboxList,
];
