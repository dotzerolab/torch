// The answers of /api/v1 as schemas: what each operation's `success.body` says and what the OpenAPI document shows. A
// named schema (`.meta({ id })`) becomes one entry of `components.schemas`; the rest is inline. The tests parse real
// answers with these schemas, so a field that appears in an answer and not here fails.
import { z } from 'zod';
import type { IssueDto } from '../issues/dto.ts';

const uuid = z.guid().meta({ id: 'Uuid', description: 'An id (a UUID in text form).' });
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
/** An ISO 8601 date-time text. Checked here, shown as `format: date-time` (a pattern for it would fill the document). */
const dateTime = z
  .string()
  .refine((value) => ISO_DATE_TIME.test(value) && !Number.isNaN(Date.parse(value)), {
    message: 'must be an ISO 8601 date-time',
  });
const timestamp = dateTime.meta({
  id: 'Timestamp',
  format: 'date-time',
  description: 'An ISO 8601 date-time in UTC.',
});

export const teamSchema = z
  .object({
    id: uuid,
    key: z.string().describe('The prefix of the identifiers of its issues, such as ENG in ENG-12.'),
    name: z.string(),
    private: z
      .boolean()
      .describe('A private team is visible only to the accounts an administrator listed on it.'),
  })
  .meta({ id: 'Team' });

export const meSchema = z
  .object({
    account: z
      .object({ id: uuid, name: z.string(), handle: z.string() })
      .describe('The service account the token belongs to.'),
    workspaceId: uuid,
    teams: z
      .array(teamSchema)
      .describe('The teams the account is listed in: all the token can see.'),
    token: z.object({
      id: uuid,
      name: z.string(),
      rateLimitPerMinute: z.number().int().describe('Requests this token may make in a minute.'),
    }),
  })
  .meta({ id: 'Me' });

/** An id in a query string: any letter case is accepted, the stored lower case is what is compared. */
export const uuidQuery = z.guid().toLowerCase();

const externalRefSchema = z
  .object({
    source: z
      .string()
      .describe('The system the issue also lives in, lower case: "crm", "helpdesk".'),
    id: z.string().describe('Its id in that system.'),
    url: z.string().nullable().describe('A link to it there, when one was given.'),
  })
  .meta({ id: 'ExternalRef' });

const dueDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe('A calendar day, YYYY-MM-DD.');

/** An issue. `description` is only there when the call reads one issue, creates one, or asks for `include=description`. */
export const issueSchema = z
  .object({
    id: uuid,
    identifier: z.string().describe('The team key and the number: ENG-12.'),
    number: z.number().int().describe('Its number in the team, never reused.'),
    teamId: uuid,
    title: z.string(),
    description: z.string().optional(),
    stateId: uuid,
    priority: z.number().int().describe('0 none, 1 urgent, 2 high, 3 medium, 4 low.'),
    estimate: z.number().int().nullable(),
    assigneeId: uuid.nullable(),
    creatorId: uuid.describe('The person or the service account that made it.'),
    parentId: uuid.nullable(),
    dueDate: dueDay.nullable(),
    sortOrder: z.number(),
    createdAt: timestamp,
    updatedAt: timestamp,
    startedAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    canceledAt: timestamp.nullable(),
    archivedAt: timestamp
      .nullable()
      .describe(
        'Set when the issue is archived; archived issues are hidden from lists unless asked for.',
      ),
    labelIds: z.array(uuid),
    externalRefs: z.array(externalRefSchema),
  })
  .meta({ id: 'Issue' });

/** Compile-time check: what the services build (`IssueDto`) is what the schema, and so the document, describes. */
type IssueDtoFitsSchema = IssueDto extends z.infer<typeof issueSchema> ? true : never;
export const issueDtoFitsSchema: IssueDtoFitsSchema = true;

export const issueEnvelope = z.object({ issue: issueSchema });

export const issueListSchema = z.object({
  issues: z.array(issueSchema),
  nextCursor: z
    .string()
    .nullable()
    .describe('Pass it as `cursor` to read the next page; null when this was the last.'),
});

/** The query of `GET /issues`: strings, as they arrive; the handler gets the parsed values. */
export const issueListQuery = z.strictObject({
  teamId: uuidQuery.optional().describe('Only the issues of this team.'),
  externalRef: z
    .string()
    .min(3)
    .max(400)
    .optional()
    .describe('`<source>:<id>`: the issue that carries this external reference (at most one).'),
  updatedAfter: dateTime
    .meta({ format: 'date-time' })
    .optional()
    .describe('Only issues changed after this time, oldest change first.'),
  includeArchived: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional()
    .describe('Archived issues are left out unless this is true.'),
  include: z
    .enum(['description'])
    .optional()
    .describe('`description` adds the text of each issue.'),
  limit: z
    .string()
    .regex(/^\d{1,4}$/)
    .transform(Number)
    .optional()
    .describe('1 to 100, default 50.'),
  cursor: z.string().min(1).max(512).optional().describe('The `nextCursor` of the previous page.'),
});
