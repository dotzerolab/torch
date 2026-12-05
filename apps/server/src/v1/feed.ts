// The event feed of /api/v1: what `GET /events` passes to the reader (events/read.ts) and how it shapes the answer.
//
// The reader already limits the feed to the events of teams the token can see and gives an actor's name only when the
// token may see that person. What it does not decide is what an event of a visible team says about OTHER things: its
// `data` holds ids and identifiers (a parent, a related issue, a team an issue came from) that were true for whoever
// made the change and may point into a team this token cannot see. `scrubEventData` takes those out, by value: any
// text equal to the id of a hidden team, to the id of an issue of a hidden team, or to an identifier or key of a hidden
// team becomes null. It does not need to know the shape of each event, so an event added later is covered too.
import { issue, team } from '@torch/shared/db/schema';
import { canSeeTeam } from '@torch/shared/permissions';
import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import type { EventDto } from '../events/read.ts';

/** The events an integrator can pull: issues only (comments are not part of v1). */
export const V1_EVENT_TYPES = [
  'issue.created',
  'issue.updated',
  'issue.state_changed',
  'issue.assigned',
  'issue.archived',
] as const;
export type V1EventType = (typeof V1_EVENT_TYPES)[number];

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDENTIFIER = /^([A-Z][A-Z0-9]{0,6})-\d{1,9}$/;
/** What somebody typed is theirs and is never touched, whatever it looks like. */
const FREE_TEXT_KEYS: ReadonlySet<string> = new Set(['title']);
/** A property that holds a team key on its own (`teamKey`, `key`). */
const KEY_PROPERTY = /(^|[a-z])[Kk]ey$/;
const CHUNK = 2000;

type Reader = Parameters<typeof canSeeTeam>[0];

export async function scrubEventData(
  tx: Tx,
  reader: Reader,
  events: EventDto[],
): Promise<EventDto[]> {
  if (events.length === 0) return events;
  const teams = await tx
    .select({ id: team.id, key: team.key, private: team.private })
    .from(team)
    .where(eq(team.workspaceId, reader.workspaceId));
  const hidden = teams.filter(
    (row) =>
      !canSeeTeam(reader, { id: row.id, workspaceId: reader.workspaceId, private: row.private }),
  );
  if (hidden.length === 0) return events;
  const hiddenTeamIds = new Set(hidden.map((row) => row.id));
  const hiddenKeys = new Set(hidden.map((row) => row.key));

  // The issues of hidden teams that the page names, found in one pass over every id-shaped text of the page.
  const named = new Set<string>();
  for (const entry of events) collectIds(entry.data, '', named);
  const hiddenIssueIds = new Set<string>();
  const candidates = [...named].filter((id) => !hiddenTeamIds.has(id));
  for (let start = 0; start < candidates.length; start += CHUNK) {
    const rows = await tx
      .select({ id: issue.id })
      .from(issue)
      .where(
        and(
          eq(issue.workspaceId, reader.workspaceId),
          inArray(issue.id, candidates.slice(start, start + CHUNK)),
          inArray(issue.teamId, [...hiddenTeamIds]),
        ),
      );
    for (const row of rows) hiddenIssueIds.add(row.id);
  }

  const hides = (text: string, property: string): boolean => {
    if (hiddenTeamIds.has(text) || hiddenIssueIds.has(text)) return true;
    const identifier = IDENTIFIER.exec(text);
    if (identifier?.[1] && hiddenKeys.has(identifier[1])) return true;
    return KEY_PROPERTY.test(property) && hiddenKeys.has(text);
  };
  const clean = (value: unknown, property: string): unknown => {
    if (typeof value === 'string') {
      return FREE_TEXT_KEYS.has(property) || !hides(value, property) ? value : null;
    }
    if (Array.isArray(value)) return value.map((entry) => clean(entry, property));
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, clean(entry, key)]),
      );
    }
    return value;
  };

  return events.map((entry) => ({
    ...entry,
    data: clean(entry.data, '') as Record<string, unknown>,
    subject: {
      ...entry.subject,
      identifier:
        entry.subject.identifier !== null && hides(entry.subject.identifier, 'identifier')
          ? null
          : entry.subject.identifier,
    },
  }));
}

function collectIds(value: unknown, property: string, into: Set<string>): void {
  if (typeof value === 'string') {
    if (!FREE_TEXT_KEYS.has(property) && UUID_TEXT.test(value)) into.add(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) collectIds(entry, property, into);
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) collectIds(entry, key, into);
  }
}
