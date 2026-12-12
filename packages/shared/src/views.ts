// What a view of issues is made of: the filter (which issues) and the display options (how they are laid out). One
// contract for the web (URL, local settings) and the server (saved views), so what one writes the other reads back.
// No Node imports: this file reaches the browser bundle.
import { z } from 'zod';
import { WORKFLOW_STATE_TYPES, type WorkflowStateType } from './db/enums.ts';

/** The workflow state types, in the order a board and a grouped list show them. */
export const VIEW_STATE_TYPES: readonly WorkflowStateType[] = WORKFLOW_STATE_TYPES;

/** An id from a URL or a request: any case is accepted, the stored lower-case form is what the code compares. */
const id = z.guid().toLowerCase();

const people = (shortcuts: readonly [string, ...string[]]) => z.union([z.enum(shortcuts), id]);

/** A cycle, project or milestone filter value: an id, or `none` for an issue without one. */
const planningRef = people(['none']);

export const DUE_FILTERS = ['overdue', 'week', 'none'] as const;
export type DueFilter = (typeof DUE_FILTERS)[number];

/** The longest text a filter searches for, in characters. */
export const MAX_FILTER_TEXT_LENGTH = 200;

/**
 * Which issues a view shows. A value inside one field is an OR, fields are an AND. `me` stands for the person who opens
 * the view; `none` for an issue with no assignee. Strict: an unknown key is an error.
 */
export const viewFilterSchema = z.strictObject({
  state: z.array(id).max(100).optional(),
  stateType: z.array(z.enum(WORKFLOW_STATE_TYPES)).max(6).optional(),
  assignee: z
    .array(people(['me', 'none']))
    .max(100)
    .optional(),
  creator: z
    .array(people(['me']))
    .max(100)
    .optional(),
  priority: z.array(z.number().int().min(0).max(4)).max(5).optional(),
  label: z.array(id).max(100).optional(),
  due: z.array(z.enum(DUE_FILTERS)).max(3).optional(),
  cycle: z.array(planningRef).max(100).optional(),
  project: z.array(planningRef).max(100).optional(),
  milestone: z.array(planningRef).max(100).optional(),
  text: z.string().trim().max(MAX_FILTER_TEXT_LENGTH).optional(),
});

export type ViewFilter = {
  state?: string[];
  stateType?: WorkflowStateType[];
  assignee?: (string | 'me' | 'none')[];
  creator?: (string | 'me')[];
  priority?: number[];
  label?: string[];
  due?: DueFilter[];
  cycle?: (string | 'none')[];
  project?: (string | 'none')[];
  milestone?: (string | 'none')[];
  text?: string;
};

/** The properties a row or a card can show, in the order the display menu lists them. */
export const PROPERTY_IDS = [
  'priority',
  'identifier',
  'state',
  'labels',
  'due',
  'estimate',
  'cycle',
  'project',
  'assignee',
  'updated',
] as const;
export type PropertyId = (typeof PROPERTY_IDS)[number];

export const LAYOUTS = ['list', 'board'] as const;
/** Group by label is not offered: an issue with two labels would appear twice. */
export const GROUPS = [
  'state',
  'stateType',
  'assignee',
  'priority',
  'team',
  'cycle',
  'project',
  'none',
] as const;
export const ORDERS = [
  'manual',
  'priority',
  'updated',
  'created',
  'due',
  'title',
  'estimate',
] as const;

export const viewDisplaySchema = z.strictObject({
  layout: z.enum(LAYOUTS),
  group: z.enum(GROUPS),
  order: z.enum(ORDERS),
  direction: z.enum(['asc', 'desc']),
  /** false hides an issue whose parent is in the same list (it shows under the parent). */
  subIssues: z.boolean(),
  properties: z.array(z.enum(PROPERTY_IDS)).max(PROPERTY_IDS.length),
  showEmptyGroups: z.boolean(),
  showArchived: z.boolean(),
});

export type ViewDisplay = {
  layout: (typeof LAYOUTS)[number];
  group: (typeof GROUPS)[number];
  order: (typeof ORDERS)[number];
  direction: 'asc' | 'desc';
  subIssues: boolean;
  properties: PropertyId[];
  showEmptyGroups: boolean;
  showArchived: boolean;
};

/** What a team opens with when nothing else was chosen: a list grouped by state, in the order people put it in. */
export const DEFAULT_DISPLAY: ViewDisplay = {
  layout: 'list',
  group: 'state',
  order: 'manual',
  direction: 'asc',
  subIssues: true,
  properties: ['priority', 'identifier', 'state', 'labels', 'due', 'assignee'],
  showEmptyGroups: false,
  showArchived: false,
};

/** The most saved views one person keeps in one team, personal and shared together. */
export const MAX_VIEWS_PER_MEMBER_PER_TEAM = 100;

/** The longest name of a saved view, in characters. */
export const MAX_VIEW_NAME_LENGTH = 80;

const viewName = z.string().trim().min(1).max(MAX_VIEW_NAME_LENGTH);

/** A saved view to create. A view belongs to one team in P1; `shared` makes it visible to everyone who sees the team. */
export const savedViewInput = z.strictObject({
  name: viewName,
  teamId: id,
  filters: viewFilterSchema,
  display: viewDisplaySchema,
  shared: z.boolean(),
});
export type SavedViewInput = z.infer<typeof savedViewInput>;

/** A change to a saved view: any of the fields but the team (a view does not move between teams), at least one. */
export const savedViewUpdateInput = z
  .strictObject({
    name: viewName.optional(),
    filters: viewFilterSchema.optional(),
    display: viewDisplaySchema.optional(),
    shared: z.boolean().optional(),
  })
  .refine((change) => Object.values(change).some((value) => value !== undefined), {
    message: 'Nothing to change.',
  });
export type SavedViewUpdateInput = z.infer<typeof savedViewUpdateInput>;

/** What the API sends for a saved view. */
export type SavedViewDto = {
  id: string;
  teamId: string;
  ownerId: string | null;
  name: string;
  filters: ViewFilter;
  display: ViewDisplay;
  shared: boolean;
  createdAt: string;
  updatedAt: string;
};
