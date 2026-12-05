// The pull feed of the outbox (spec section 11): the committed events of one workspace in commit order, for the teams
// the caller can see, behind an opaque cursor. Events are numbered per workspace as their transaction commits (see
// migration 0009), so a reader that has seen number N has seen every committed event below N: a cursor never skips a row.
//
// A page is read in ONE repeatable read, read only transaction. The head (`event_sequence.last_seq`), the pruned
// prefix (`pruned_through`) and the rows all come from the same snapshot, so a commit or a prune that lands while the
// page is read can neither hide a row below the head nor leave a hole behind the cursor.
import {
  type ActivityClient,
  event,
  eventSequence,
  member,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { type Actor, canSeeMember, canSeeTeam } from '@torch/shared/permissions';
import { and, asc, eq, gt, inArray, lte } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import type { Failure } from '../issues/update-issue.ts';
import { refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';

export type EventDto = {
  id: string;
  cursor: string;
  type: string;
  version: number;
  occurredAt: string;
  workspaceId: string;
  teamId: string | null;
  actor: {
    id: string | null;
    kind: 'person' | 'service' | 'system';
    client: ActivityClient;
    /** Only for a member the reader may see; null for the others and for the system. */
    name: string | null;
  };
  subject: { type: string; id: string; identifier: string | null };
  data: Record<string, unknown>;
};

export type EventPage = { events: EventDto[]; nextCursor: string; hasMore: boolean };

export type ReadEventsOptions = {
  /** An opaque cursor, `latest` for "from now on", or nothing for the oldest event that is kept. */
  after?: string;
  limit?: number;
  types?: readonly string[];
  teamId?: string;
  /** How many numbers one call looks across. Tests lower it; the API never does. */
  window?: number;
  /**
   * Shapes the page before it leaves, inside the page's own read only snapshot and with the reader as the database
   * says now (a team made visible or hidden between two reads never shows through a reference). The API scrubs `data`
   * here (v1/feed.ts). It may drop or change what is in an event, never add events.
   */
  shape?: (tx: Tx, reader: Actor, events: EventDto[]) => Promise<EventDto[]>;
};

export const EVENT_WINDOW = 5000;
export const DEFAULT_EVENT_LIMIT = 100;
export const MAX_EVENT_LIMIT = 200;

const CURSOR_VERSION = 'v1';

/** Opaque and versioned: the text says nothing a client may rely on, and a later version can change what is inside. */
export const encodeEventCursor = (seq: number): string =>
  Buffer.from(`${CURSOR_VERSION}:${seq}`, 'utf8').toString('base64url');

export function decodeEventCursor(text: string): number | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const match = /^v1:(\d{1,16})$/.exec(Buffer.from(text, 'base64url').toString('utf8'));
  if (!match) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) ? seq : null;
}

const invalid = (message: string) => refuse('invalid_input', 400, { message });

export function readEvents(
  orm: Orm,
  requested: ClientActor,
  options: ReadEventsOptions = {},
): Promise<{ ok: true; value: EventPage } | Failure> {
  const limit = options.limit ?? DEFAULT_EVENT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENT_LIMIT) {
    return Promise.resolve(invalid(`limit must be an integer from 1 to ${MAX_EVENT_LIMIT}.`));
  }
  let after: number | 'latest' | undefined;
  if (options.after === 'latest') after = 'latest';
  else if (options.after !== undefined) {
    const decoded = decodeEventCursor(options.after);
    if (decoded === null) return Promise.resolve(invalid('after is not a valid cursor.'));
    after = decoded;
  }
  return orm.transaction((tx) => read(tx, requested, { ...options, limit }, after), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}

async function read(
  tx: Tx,
  requested: ClientActor,
  options: ReadEventsOptions & { limit: number },
  after: number | 'latest' | undefined,
): Promise<{ ok: true; value: EventPage } | Failure> {
  const actor = await currentActor(tx, requested);
  if (!actor) return refuse('unauthenticated', 401);

  const teams = await tx
    .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
    .from(team)
    .where(eq(team.workspaceId, actor.workspaceId));
  let visible = teams.filter((access) => canSeeTeam(actor, access)).map((access) => access.id);
  if (options.teamId !== undefined) {
    if (!visible.includes(options.teamId)) return refuse('not_found', 404);
    visible = [options.teamId];
  }

  const [sequence] = await tx
    .select({ head: eventSequence.lastSeq, pruned: eventSequence.prunedThrough })
    .from(eventSequence)
    .where(eq(eventSequence.workspaceId, actor.workspaceId));
  const head = sequence?.head ?? 0;
  const pruned = sequence?.pruned ?? 0;

  if (after === 'latest') return { ok: true, value: page([], head, false) };
  const start = after ?? pruned;
  if (start < pruned) return refuse('cursor_expired', 410);

  const windowEnd = Math.min(head, start + (options.window ?? EVENT_WINDOW));
  const types = options.types && options.types.length > 0 ? options.types : undefined;
  const rows =
    visible.length === 0 || windowEnd <= start
      ? []
      : await tx
          .select()
          .from(event)
          .where(
            and(
              eq(event.workspaceId, actor.workspaceId),
              gt(event.seq, start),
              lte(event.seq, windowEnd),
              inArray(event.teamId, visible),
              types ? inArray(event.type, [...types]) : undefined,
            ),
          )
          .orderBy(asc(event.seq))
          .limit(options.limit + 1);

  const shown = rows.slice(0, options.limit);
  const actors = await actorsFor(tx, actor, shown);
  const unshaped = shown.map((row) => toEventDto(row, actors));
  const events = options.shape ? await options.shape(tx, actor, unshaped) : unshaped;
  const last = shown.at(-1);
  if (rows.length > options.limit && last?.seq != null) {
    return { ok: true, value: { events, nextCursor: encodeEventCursor(last.seq), hasMore: true } };
  }
  // Nothing more in this window: the cursor moves to the end of what was looked at, so rows the reader may not see (or
  // that the type filter dropped) are not read again. A window that stopped before the head is not the end.
  const more = windowEnd < head;
  return {
    ok: true,
    value: { events, nextCursor: encodeEventCursor(more ? windowEnd : head), hasMore: more },
  };
}

const page = (events: EventDto[], at: number, hasMore: boolean): EventPage => ({
  events,
  nextCursor: encodeEventCursor(at),
  hasMore,
});

type EventRow = typeof event.$inferSelect;

/** What an event says about its actor: the kind of member (always), and the name when the reader may see them. */
type ActorInfo = { kind: 'person' | 'service'; name: string | null };

/**
 * The actors on this page. Their kind is always given (it is not personal: it only says whether the id is a person or an
 * integrator's account). Their name only for the ones the reader may see (`canSeeMember`): everybody for an owner, a
 * member or an admin; the people and accounts who share a team for a guest.
 */
async function actorsFor(
  tx: Tx,
  reader: Awaited<ReturnType<typeof currentActor>> & object,
  rows: EventRow[],
): Promise<Map<string, ActorInfo>> {
  const ids = [...new Set(rows.flatMap((row) => (row.actorId ? [row.actorId] : [])))];
  const actors = new Map<string, ActorInfo>();
  if (ids.length === 0) return actors;
  const people = await tx
    .select({
      id: member.id,
      workspaceId: member.workspaceId,
      name: member.name,
      kind: member.kind,
    })
    .from(member)
    .where(and(eq(member.workspaceId, reader.workspaceId), inArray(member.id, ids)));
  const memberships = await tx
    .select({ memberId: teamMember.memberId, teamId: teamMember.teamId })
    .from(teamMember)
    .where(and(eq(teamMember.workspaceId, reader.workspaceId), inArray(teamMember.memberId, ids)));
  for (const person of people) {
    const teamIds = new Set(
      memberships.filter((row) => row.memberId === person.id).map((row) => row.teamId),
    );
    const visible = canSeeMember(reader, {
      id: person.id,
      workspaceId: person.workspaceId,
      teamIds,
    });
    actors.set(person.id, { kind: person.kind, name: visible ? person.name : null });
  }
  return actors;
}

function toEventDto(row: EventRow, actors: Map<string, ActorInfo>): EventDto {
  const identifier = row.data.identifier;
  return {
    id: row.id,
    cursor: encodeEventCursor(row.seq ?? 0),
    type: row.type,
    version: row.version,
    occurredAt: row.occurredAt.toISOString(),
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    actor: {
      id: row.actorId,
      // No actor is the system. A member the reader cannot look up (it cannot happen for a row that exists) is a person.
      kind: row.actorId ? (actors.get(row.actorId)?.kind ?? 'person') : 'system',
      client: row.client,
      name: row.actorId ? (actors.get(row.actorId)?.name ?? null) : null,
    },
    subject: {
      type: row.subjectType,
      id: row.subjectId,
      identifier: typeof identifier === 'string' ? identifier : null,
    },
    data: row.data,
  };
}
