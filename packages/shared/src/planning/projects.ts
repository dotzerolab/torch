// What a client may send to create or change a project, a milestone, a project update or an initiative. Shared so the
// web validates before sending and the server validates what arrives. No Node imports: this file reaches the browser
// bundle.
import { z } from 'zod';
import { PROJECT_HEALTHS, PROJECT_STATUSES } from '../db/enums.ts';

export { PROJECT_HEALTHS, PROJECT_STATUSES };

/** An id from a request: any case is accepted, the stored lower-case form is what the code compares. */
const id = z.guid().toLowerCase();

export const MAX_PROJECT_NAME_LENGTH = 120;
export const MAX_PROJECT_SUMMARY_LENGTH = 255;
export const MAX_PROJECT_CONTENT_LENGTH = 100_000;
export const MAX_PROJECT_ICON_LENGTH = 32;
export const MAX_MILESTONE_DESCRIPTION_LENGTH = 10_000;
export const MAX_PROJECT_UPDATE_LENGTH = 20_000;
export const MAX_INITIATIVE_DESCRIPTION_LENGTH = 10_000;
/** The most teams or people one project or initiative lists in one call. */
export const MAX_PROJECT_TEAMS = 50;
export const MAX_PROJECT_MEMBERS = 200;
export const MAX_INITIATIVE_PROJECTS = 200;

/** A calendar day, `YYYY-MM-DD`, that exists. */
export const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date is YYYY-MM-DD')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  }, 'not a real date');

const name = z.string().trim().min(1).max(MAX_PROJECT_NAME_LENGTH);
const ids = (max: number) => z.array(id).max(max);
const unique = <T extends string>(list: T[]) => new Set(list).size === list.length;

const startBeforeTarget = (value: { startDate?: string | null; targetDate?: string | null }) =>
  !value.startDate || !value.targetDate || value.targetDate >= value.startDate;
const DATES_ORDER = { message: 'targetDate is before startDate', path: ['targetDate'] };

const projectFields = {
  name,
  icon: z.string().max(MAX_PROJECT_ICON_LENGTH).nullable(),
  summary: z.string().max(MAX_PROJECT_SUMMARY_LENGTH),
  content: z.string().max(MAX_PROJECT_CONTENT_LENGTH),
  leadId: id.nullable(),
  status: z.enum(PROJECT_STATUSES),
  startDate: calendarDate.nullable(),
  targetDate: calendarDate.nullable(),
};

/** A new project: a name and at least one team; everything else is optional. */
export const projectCreateInput = z
  .strictObject({
    name: projectFields.name,
    teamIds: z
      .array(id)
      .min(1)
      .max(MAX_PROJECT_TEAMS)
      .refine(unique, { message: 'a team is listed once' }),
    icon: projectFields.icon.optional(),
    summary: projectFields.summary.optional(),
    content: projectFields.content.optional(),
    leadId: projectFields.leadId.optional(),
    memberIds: ids(MAX_PROJECT_MEMBERS)
      .refine(unique, { message: 'a person is listed once' })
      .optional(),
    status: projectFields.status.optional(),
    startDate: projectFields.startDate.optional(),
    targetDate: projectFields.targetDate.optional(),
  })
  .refine(startBeforeTarget, DATES_ORDER);
export type ProjectCreateInput = z.infer<typeof projectCreateInput>;

/** A change to a project: any non-empty subset of its own fields. Teams and members have their own calls. */
export const projectUpdateInput = z
  .strictObject({
    name: projectFields.name.optional(),
    icon: projectFields.icon.optional(),
    summary: projectFields.summary.optional(),
    content: projectFields.content.optional(),
    leadId: projectFields.leadId.optional(),
    status: projectFields.status.optional(),
    startDate: projectFields.startDate.optional(),
    targetDate: projectFields.targetDate.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'at least one field is required',
  })
  .refine(startBeforeTarget, DATES_ORDER);
export type ProjectUpdateInput = z.infer<typeof projectUpdateInput>;

/** The whole list of people on a project besides its lead. */
export const projectMembersInput = z.strictObject({
  memberIds: ids(MAX_PROJECT_MEMBERS).refine(unique, { message: 'a person is listed once' }),
});
export type ProjectMembersInput = z.infer<typeof projectMembersInput>;

// ---- milestones ----

const milestoneName = z.string().trim().min(1).max(MAX_PROJECT_NAME_LENGTH);
const milestoneDescription = z.string().max(MAX_MILESTONE_DESCRIPTION_LENGTH);

export const milestoneCreateInput = z.strictObject({
  name: milestoneName,
  description: milestoneDescription.optional(),
  targetDate: calendarDate.nullable().optional(),
});
export type MilestoneCreateInput = z.infer<typeof milestoneCreateInput>;

export const milestoneUpdateInput = z
  .strictObject({
    name: milestoneName.optional(),
    description: milestoneDescription.optional(),
    targetDate: calendarDate.nullable().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'at least one field is required',
  });
export type MilestoneUpdateInput = z.infer<typeof milestoneUpdateInput>;

/** The new order of every milestone of a project: each id once. */
export const milestoneOrderInput = z.strictObject({
  milestoneIds: ids(500).refine(unique, { message: 'a milestone is listed once' }),
});
export type MilestoneOrderInput = z.infer<typeof milestoneOrderInput>;

// ---- project updates ----

const updateBody = z.string().max(MAX_PROJECT_UPDATE_LENGTH);

export const projectUpdatePostInput = z.strictObject({
  health: z.enum(PROJECT_HEALTHS),
  body: updateBody,
});
export type ProjectUpdatePostInput = z.infer<typeof projectUpdatePostInput>;

export const projectUpdateEditInput = z
  .strictObject({ health: z.enum(PROJECT_HEALTHS).optional(), body: updateBody.optional() })
  .refine((value) => value.health !== undefined || value.body !== undefined, {
    message: 'at least one field is required',
  });
export type ProjectUpdateEditInput = z.infer<typeof projectUpdateEditInput>;

// ---- initiatives ----

const initiativeName = z.string().trim().min(1).max(MAX_PROJECT_NAME_LENGTH);
const initiativeDescription = z.string().max(MAX_INITIATIVE_DESCRIPTION_LENGTH);

export const initiativeCreateInput = z.strictObject({
  name: initiativeName,
  description: initiativeDescription.optional(),
  ownerId: id.nullable().optional(),
  targetDate: calendarDate.nullable().optional(),
});
export type InitiativeCreateInput = z.infer<typeof initiativeCreateInput>;

export const initiativeUpdateInput = z
  .strictObject({
    name: initiativeName.optional(),
    description: initiativeDescription.optional(),
    ownerId: id.nullable().optional(),
    targetDate: calendarDate.nullable().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'at least one field is required',
  });
export type InitiativeUpdateInput = z.infer<typeof initiativeUpdateInput>;

export const initiativeProjectsInput = z.strictObject({
  projectIds: ids(MAX_INITIATIVE_PROJECTS).refine(unique, { message: 'a project is listed once' }),
});
export type InitiativeProjectsInput = z.infer<typeof initiativeProjectsInput>;
