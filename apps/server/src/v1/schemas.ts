// The answers of /api/v1 as schemas: what each operation's `success.body` says and what the OpenAPI document shows. A
// named schema (`.meta({ id })`) becomes one entry of `components.schemas`; the rest is inline. The tests parse real
// answers with these schemas, so a field that appears in an answer and not here fails.
import { z } from 'zod';

const uuid = z.guid().meta({ id: 'Uuid', description: 'An id (a UUID in text form).' });
const timestamp = z.iso
  .datetime()
  .meta({ id: 'Timestamp', description: 'An ISO 8601 date-time in UTC.' });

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

export { timestamp, uuid };
