// What an issue template is made of: a name, a team and the fields a new issue starts with. One contract for the server
// (validation, the API) and the web (the form, the picker). A template holds ids and plain values, never a copy of a
// label or a person: the picker looks them up again when it is used, so a stale one fills what is still there.
// No Node imports: this file reaches the browser bundle.
import { z } from 'zod';
import { MAX_DESCRIPTION_LENGTH } from './mutations/issue.ts';

/** A team keeps at most this many templates. */
export const MAX_TEMPLATES_PER_TEAM = 50;
/** The longest name of a template, in characters. */
export const MAX_TEMPLATE_NAME_LENGTH = 80;
/** The longest title a template can prefill, in characters (the limit of an issue's title). */
export const MAX_TEMPLATE_TITLE_LENGTH = 255;
/** The longest due date a template holds, in days after the issue is created. */
export const MAX_DUE_IN_DAYS = 365;
/** Labels a template can carry (the limit of an issue's create call). */
export const MAX_TEMPLATE_LABELS = 50;

/** An id from a request: any case is accepted, the stored lower-case form is what the code compares. */
const id = z.guid().toLowerCase();

/**
 * The fields an issue starts with. Every one is optional: a template may fill only a description. The due date is a
 * number of days after the issue is created (0 is the day of creation), so a template never goes out of date. Strict: an
 * unknown key is an error.
 */
export const templateFields = z.strictObject({
  title: z.string().trim().min(1).max(MAX_TEMPLATE_TITLE_LENGTH).optional(),
  description: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
  stateId: id.optional(),
  priority: z.number().int().min(0).max(4).optional(),
  estimate: z.number().int().min(0).max(64).nullable().optional(),
  assigneeId: id.nullable().optional(),
  labelIds: z.array(id).max(MAX_TEMPLATE_LABELS).optional(),
  dueInDays: z.number().int().min(0).max(MAX_DUE_IN_DAYS).optional(),
});
export type TemplateFields = z.infer<typeof templateFields>;

const templateName = z.string().trim().min(1).max(MAX_TEMPLATE_NAME_LENGTH);

/** A template to create. It belongs to one team in P1; nobody but an owner or admin who can see the team writes one. */
export const templateInput = z.strictObject({
  name: templateName,
  teamId: id,
  fields: templateFields,
});
export type TemplateInput = z.infer<typeof templateInput>;

/**
 * A change to a template: its name, its fields (which replace the old ones as a whole), or both. Never the team: a
 * template does not move between teams, so the body is strict and `teamId` is refused.
 */
export const templateUpdateInput = z
  .strictObject({
    name: templateName.optional(),
    fields: templateFields.optional(),
  })
  .refine((change) => Object.values(change).some((value) => value !== undefined), {
    message: 'Nothing to change.',
  });
export type TemplateUpdateInput = z.infer<typeof templateUpdateInput>;

/** What the API sends for a template. */
export type TemplateDto = {
  id: string;
  teamId: string;
  name: string;
  fields: TemplateFields;
  createdAt: string;
  updatedAt: string;
};
