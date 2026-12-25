// Projects, project updates and cycles. Plain data: the server binds a handler to each definition. A project is read
// through the teams the person sees, so a team they do not see is never named here: `teams` lists the visible ones only.
import { PROJECT_HEALTHS, PROJECT_STATUSES } from '@torch/shared/planning/projects';
import { z } from 'zod';
import { defineTool, type ToolDefinition } from '../define.ts';
import { pageInput, pageOutput } from '../page.ts';
import { person } from './issues.ts';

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
    'The projects the person can see, newest first. A project is seen through the teams the person sees, and only those teams are named. `team` limits the list to one team (its key), `status` to the given statuses; `detail` adds each summary and its latest status update. Archived projects are left out.',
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

export const planningTools: readonly ToolDefinition[] = [
  projectList,
  projectGet,
  projectUpdatePost,
];
