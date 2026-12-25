// Reading and changing a person's notifications (spec section 14). The rows are made by the consumer (consume.ts); this is
// the only place they are read, and it judges every row WHEN IT IS READ, not when it was made:
// - a row is the recipient's alone (`canReadNotification`): every query starts at the caller's own rows;
// - the issue of a row is shown only while the reader can see its team (`canSeeNotificationSubject`), the handoff only
//   while the reader may read it (`canReadHandoff`: a canceled handoff, or one the reader is no longer a party to, is
//   gone). A row whose subject the reader cannot see is left out of the list AND the count, not shown blank, and it
//   returns if they regain the access;
// - titles are looked up now, so a rename shows through; nothing private is kept in the row;
// - a kind the person switched off for the app is left out too (the row stays, for the mail and for switching it back on).
// Marking read and archiving take ids and ignore the ones that are not the caller's, silently: no answer lets anyone probe
// whether an id exists.
import {
  handoff,
  handoffRecipient,
  issue,
  member,
  notification,
  notificationPreference,
  team,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import {
  type Actor,
  canReadHandoff,
  canReadNotification,
  canSeeMember,
  canSeeNotificationSubject,
  type HandoffAccess,
  type TeamAccess,
} from '@torch/shared/permissions';
import {
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  notInArray,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import type { PersonRef } from '../handoffs/dto.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import {
  isNotificationKind,
  NOTIFICATION_KIND_IDS,
  NOTIFICATION_KINDS,
  type NotificationKind,
} from './kinds.ts';

export type NotificationResult<T> = { ok: true; value: T } | Failure;

export type NotificationDto = {
  id: string;
  kind: string;
  createdAt: string;
  readAt: string | null;
  /** Null for a change made by nobody, and for a person the reader may not see (a guest sees their own teams' people). */
  actor: PersonRef | null;
  issue: { id: string; identifier: string; title: string } | null;
  handoff: { id: string; number: number; title: string } | null;
  /** The comment it is about, or null when there is none, or it is deleted or gone. */
  comment: { id: string } | null;
  /** The state an issue moved to, for a followed issue's change. */
  state: { id: string; name: string } | null;
};

export type PreferenceDto = { kind: NotificationKind; inApp: boolean; email: boolean };
export type PreferenceInput = { kind: string; inApp: boolean; email: boolean };

export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 100;
/** The count stops here: the badge shows 999+ and a long backlog never costs a long scan. */
export const MAX_COUNT = 1000;
export const MAX_IDS = 200;
const LIST_CHUNK = 200;
const COUNT_CHUNK = 500;

/** A stored notification, as the queries read it. */
export type NotificationRow = typeof notification.$inferSelect;
type Row = NotificationRow & { stamp: string };

// A cursor is the creation time of the last row of a page, with microseconds, and its id. Opaque to callers.
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
export const encodeCursor = (stamp: string, id: string) =>
  Buffer.from(`${stamp}|${id}`, 'utf8').toString('base64url');

export function decodeCursor(cursor: string): { stamp: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  const [stamp, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !stamp || !id || !STAMP.test(stamp) || !isUuid(id)) return null;
  return { stamp, id };
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

/** The kinds the person has switched off for the app: a stored choice, or the default of a kind they never set. */
async function kindsOffInApp(tx: Tx, actor: Actor): Promise<NotificationKind[]> {
  const stored = await tx
    .select({ kind: notificationPreference.kind, inApp: notificationPreference.inApp })
    .from(notificationPreference)
    .where(
      and(
        eq(notificationPreference.workspaceId, actor.workspaceId),
        eq(notificationPreference.memberId, actor.memberId),
      ),
    );
  const choice = new Map(stored.map((row) => [row.kind, row.inApp]));
  return NOTIFICATION_KIND_IDS.filter(
    (kind) => !(choice.get(kind) ?? NOTIFICATION_KINDS[kind].defaults.inApp),
  );
}

/**
 * The ids of the rows the reader may be shown: their issue's team is visible and their handoff is readable. The email
 * dispatcher asks the same question before it sends, so a mail and the list answer alike.
 */
export async function visibleIds(
  tx: Tx,
  actor: Actor,
  rows: readonly NotificationRow[],
): Promise<Set<string>> {
  const issueIds = [...new Set(rows.flatMap((row) => (row.issueId ? [row.issueId] : [])))];
  const handoffIds = [...new Set(rows.flatMap((row) => (row.handoffId ? [row.handoffId] : [])))];

  const teams = new Map<string, TeamAccess>();
  if (issueIds.length > 0) {
    const found = await tx
      .select({ id: issue.id, teamId: issue.teamId, private: team.private })
      .from(issue)
      .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
      .where(and(eq(issue.workspaceId, actor.workspaceId), inArray(issue.id, issueIds)));
    for (const row of found) {
      teams.set(row.id, { id: row.teamId, workspaceId: actor.workspaceId, private: row.private });
    }
  }

  const accesses = new Map<string, HandoffAccess>();
  if (handoffIds.length > 0) {
    const handoffs = await tx
      .select()
      .from(handoff)
      .where(and(eq(handoff.workspaceId, actor.workspaceId), inArray(handoff.id, handoffIds)));
    const recipients = await tx
      .select({ handoffId: handoffRecipient.handoffId, memberId: handoffRecipient.memberId })
      .from(handoffRecipient)
      .where(
        and(
          eq(handoffRecipient.workspaceId, actor.workspaceId),
          inArray(handoffRecipient.handoffId, handoffIds),
        ),
      );
    for (const row of handoffs) {
      accesses.set(row.id, {
        workspaceId: row.workspaceId,
        senderId: row.senderId,
        recipientIds: recipients.filter((r) => r.handoffId === row.id).map((r) => r.memberId),
        released: row.releasedAt !== null,
        canceled: row.canceledAt !== null,
      });
    }
  }

  const visible = new Set<string>();
  for (const row of rows) {
    if (!canReadNotification(actor, row)) continue;
    if (row.issueId) {
      const access = teams.get(row.issueId);
      if (!access || !canSeeNotificationSubject(actor, access)) continue;
    }
    if (row.handoffId) {
      // A handoff is judged by the rule of handoffs, never by "has no team".
      const access = accesses.get(row.handoffId);
      if (!access || !canReadHandoff(actor, access)) continue;
    }
    visible.add(row.id);
  }
  return visible;
}

type Scan = {
  unreadOnly: boolean;
  after: { stamp: string; id: string } | null;
  off: NotificationKind[];
};

/** Walks the caller's rows newest first in chunks and keeps the visible ones, until `want` are found or the rows end. */
async function scan(tx: Tx, actor: Actor, opts: Scan, want: number, chunk: number): Promise<Row[]> {
  const found: Row[] = [];
  let after = opts.after;
  for (;;) {
    const conditions: SQL[] = [
      eq(notification.workspaceId, actor.workspaceId),
      eq(notification.recipientId, actor.memberId),
      isNull(notification.archivedAt),
    ];
    if (opts.unreadOnly) conditions.push(isNull(notification.readAt));
    if (opts.off.length > 0) conditions.push(notInArray(notification.kind, opts.off));
    if (after) {
      conditions.push(
        sql`(${notification.createdAt}, ${notification.id}) < (${after.stamp}::timestamptz, ${after.id}::uuid)`,
      );
    }
    const rows: Row[] = await tx
      .select({
        ...getTableColumns(notification),
        stamp: sql<string>`to_char(${notification.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(notification)
      .where(and(...conditions))
      .orderBy(desc(notification.createdAt), desc(notification.id))
      .limit(chunk);
    const visible = await visibleIds(tx, actor, rows);
    for (const row of rows) {
      if (visible.has(row.id)) found.push(row);
      if (found.length >= want) return found;
    }
    const last = rows.at(-1);
    if (rows.length < chunk || !last) return found;
    after = { stamp: last.stamp, id: last.id };
  }
}

/** What the rows point to, as the database says now: issue titles, handoff titles, people, comments, states. */
export async function toDtos(
  tx: Tx,
  actor: Actor,
  rows: readonly NotificationRow[],
): Promise<NotificationDto[]> {
  const ids = <T>(pick: (row: NotificationRow) => T | null | undefined) => [
    ...new Set(rows.flatMap((row) => pick(row) ?? [])),
  ];
  const issueIds = ids((row) => row.issueId);
  const handoffIds = ids((row) => row.handoffId);
  const actorIds = ids((row) => row.actorId);
  const commentIds = ids((row) => row.commentId);
  const stateIds = ids((row) => {
    const stateId = row.kind === 'subscribed_state' ? row.data.stateId : undefined;
    return typeof stateId === 'string' && isUuid(stateId) ? stateId : null;
  });

  const issues = new Map<string, { identifier: string; title: string }>();
  if (issueIds.length > 0) {
    for (const row of await tx
      .select({ id: issue.id, number: issue.number, title: issue.title, key: team.key })
      .from(issue)
      .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
      .where(and(eq(issue.workspaceId, actor.workspaceId), inArray(issue.id, issueIds)))) {
      issues.set(row.id, { identifier: `${row.key}-${row.number}`, title: row.title });
    }
  }
  const handoffs = new Map<string, { number: number; title: string }>();
  if (handoffIds.length > 0) {
    for (const row of await tx
      .select({ id: handoff.id, number: handoff.number, title: handoff.title })
      .from(handoff)
      .where(and(eq(handoff.workspaceId, actor.workspaceId), inArray(handoff.id, handoffIds)))) {
      handoffs.set(row.id, { number: row.number, title: row.title });
    }
  }
  const people = new Map<string, PersonRef>();
  if (actorIds.length > 0) {
    const found = await tx
      .select({ id: member.id, name: member.name, handle: member.handle })
      .from(member)
      .where(and(eq(member.workspaceId, actor.workspaceId), inArray(member.id, actorIds)));
    const memberships = await tx
      .select({ memberId: teamMember.memberId, teamId: teamMember.teamId })
      .from(teamMember)
      .where(
        and(eq(teamMember.workspaceId, actor.workspaceId), inArray(teamMember.memberId, actorIds)),
      );
    for (const person of found) {
      const teamIds = new Set(
        memberships.filter((m) => m.memberId === person.id).map((m) => m.teamId),
      );
      if (canSeeMember(actor, { id: person.id, workspaceId: actor.workspaceId, teamIds })) {
        people.set(person.id, person);
      }
    }
  }
  const liveComments = new Set<string>();
  if (commentIds.length > 0) {
    const found = await tx.execute<{ id: string }>(sql`
      select id from comment
       where workspace_id = ${actor.workspaceId} and deleted_at is null
         and id in (${sql.join(
           commentIds.map((id) => sql`${id}::uuid`),
           sql`, `,
         )})`);
    for (const row of found.rows) liveComments.add(row.id);
  }
  const states = new Map<string, string>();
  if (stateIds.length > 0) {
    for (const row of await tx
      .select({ id: workflowState.id, name: workflowState.name })
      .from(workflowState)
      .where(
        and(eq(workflowState.workspaceId, actor.workspaceId), inArray(workflowState.id, stateIds)),
      )) {
      states.set(row.id, row.name);
    }
  }

  return rows.map((row) => {
    const subject = row.issueId ? issues.get(row.issueId) : undefined;
    const handoffRow = row.handoffId ? handoffs.get(row.handoffId) : undefined;
    const stateId = row.kind === 'subscribed_state' ? row.data.stateId : undefined;
    const stateName = typeof stateId === 'string' ? states.get(stateId) : undefined;
    return {
      id: row.id,
      kind: row.kind,
      createdAt: row.createdAt.toISOString(),
      readAt: iso(row.readAt),
      actor: row.actorId ? (people.get(row.actorId) ?? null) : null,
      issue: row.issueId && subject ? { id: row.issueId, ...subject } : null,
      handoff: row.handoffId && handoffRow ? { id: row.handoffId, ...handoffRow } : null,
      comment: row.commentId && liveComments.has(row.commentId) ? { id: row.commentId } : null,
      state: typeof stateId === 'string' && stateName ? { id: stateId, name: stateName } : null,
    };
  });
}

const unauthenticated = () => refuse('unauthenticated', 401);

/** The caller's notifications, newest first, 50 a page (100 at most), the ones they may be shown only. */
export async function listNotifications(
  orm: Orm,
  requested: ClientActor,
  opts: { unreadOnly?: boolean; cursor?: string; limit?: number } = {},
): Promise<NotificationResult<{ notifications: NotificationDto[]; nextCursor: string | null }>> {
  const limit = opts.limit ?? DEFAULT_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    return refuse('invalid_input', 400, { message: `limit must be 1 to ${MAX_PAGE}.` });
  }
  const after = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
  if (opts.cursor !== undefined && !after) {
    return refuse('invalid_input', 400, { message: 'The cursor is not valid.' });
  }
  return orm.transaction(
    async (tx) => {
      const actor = await currentActor(tx, requested);
      if (!actor) return unauthenticated();
      const off = await kindsOffInApp(tx, actor);
      const found = await scan(
        tx,
        actor,
        { unreadOnly: opts.unreadOnly === true, after, off },
        limit + 1,
        LIST_CHUNK,
      );
      const shown = found.slice(0, limit);
      const last = shown.at(-1);
      return {
        ok: true as const,
        value: {
          notifications: await toDtos(tx, actor, shown),
          nextCursor: found.length > limit && last ? encodeCursor(last.stamp, last.id) : null,
        },
      };
    },
    { accessMode: 'read only' },
  );
}

/** How many unread notifications the caller may be shown, by the rules of the list, up to `MAX_COUNT`. */
export async function unreadCount(
  orm: Orm,
  requested: ClientActor,
): Promise<NotificationResult<number>> {
  return orm.transaction(
    async (tx) => {
      const actor = await currentActor(tx, requested);
      if (!actor) return unauthenticated();
      const off = await kindsOffInApp(tx, actor);
      const found = await scan(
        tx,
        actor,
        { unreadOnly: true, after: null, off },
        MAX_COUNT,
        COUNT_CHUNK,
      );
      return { ok: true as const, value: found.length };
    },
    { accessMode: 'read only' },
  );
}

async function changeOwn(
  orm: Orm,
  requested: ClientActor,
  ids: string[] | 'all',
  set: Record<string, unknown>,
  unchanged: SQL,
): Promise<NotificationResult<{ updated: number }>> {
  const own = ids === 'all' ? [] : [...new Set(ids.filter(isUuid))].slice(0, MAX_IDS);
  return orm.transaction(async (tx) => {
    const actor = await currentActor(tx, requested);
    if (!actor) return unauthenticated();
    if (ids !== 'all' && own.length === 0) return { ok: true as const, value: { updated: 0 } };
    const updated = await tx
      .update(notification)
      .set(set)
      .where(
        and(
          eq(notification.workspaceId, actor.workspaceId),
          eq(notification.recipientId, actor.memberId),
          unchanged,
          ids === 'all' ? isNull(notification.archivedAt) : inArray(notification.id, own),
        ),
      )
      .returning({ id: notification.id });
    return { ok: true as const, value: { updated: updated.length } };
  });
}

/** Marks the caller's own rows among `ids` as read; any other id is ignored. */
export const markRead = (orm: Orm, requested: ClientActor, ids: string[]) =>
  changeOwn(orm, requested, ids, { readAt: sql`now()` }, isNull(notification.readAt));

/** Marks every row of the caller as read. */
export const markAllRead = (orm: Orm, requested: ClientActor) =>
  changeOwn(orm, requested, 'all', { readAt: sql`now()` }, isNull(notification.readAt));

/** Archives the caller's own rows among `ids` (and marks them read); any other id is ignored. */
export const archive = (orm: Orm, requested: ClientActor, ids: string[]) =>
  changeOwn(
    orm,
    requested,
    ids,
    { archivedAt: sql`now()`, readAt: sql`coalesce(${notification.readAt}, now())` },
    isNull(notification.archivedAt),
  );

async function preferencesOf(tx: Tx, actor: Actor): Promise<PreferenceDto[]> {
  const stored = await tx
    .select()
    .from(notificationPreference)
    .where(
      and(
        eq(notificationPreference.workspaceId, actor.workspaceId),
        eq(notificationPreference.memberId, actor.memberId),
      ),
    );
  const byKind = new Map(stored.map((row) => [row.kind, row]));
  return NOTIFICATION_KIND_IDS.map((kind) => {
    const row = byKind.get(kind);
    return {
      kind,
      inApp: row?.inApp ?? NOTIFICATION_KINDS[kind].defaults.inApp,
      email: row?.email ?? NOTIFICATION_KINDS[kind].defaults.email,
    };
  });
}

/** Every kind with the caller's choice, or the default of a kind they never set. */
export function getPreferences(
  orm: Orm,
  requested: ClientActor,
): Promise<NotificationResult<PreferenceDto[]>> {
  return orm.transaction(
    async (tx) => {
      const actor = await currentActor(tx, requested);
      if (!actor) return unauthenticated();
      return { ok: true as const, value: await preferencesOf(tx, actor) };
    },
    { accessMode: 'read only' },
  );
}

/** Stores the listed choices (the others stay as they were) and answers every kind. An unknown or repeated kind is 400. */
export async function setPreferences(
  orm: Orm,
  requested: ClientActor,
  prefs: PreferenceInput[],
): Promise<NotificationResult<PreferenceDto[]>> {
  const seen = new Set<string>();
  for (const pref of prefs) {
    if (!isNotificationKind(pref.kind)) {
      return refuse('invalid_input', 400, { message: 'kind is not a notification kind.' });
    }
    if (seen.has(pref.kind)) {
      return refuse('invalid_input', 400, { message: 'A kind can be listed once.' });
    }
    seen.add(pref.kind);
  }
  return orm.transaction(async (tx) => {
    const actor = await currentActor(tx, requested);
    if (!actor) return unauthenticated();
    if (prefs.length > 0) {
      await tx
        .insert(notificationPreference)
        .values(
          prefs.map((pref) => ({
            workspaceId: actor.workspaceId,
            memberId: actor.memberId,
            kind: pref.kind,
            inApp: pref.inApp,
            email: pref.email,
          })),
        )
        .onConflictDoUpdate({
          target: [notificationPreference.memberId, notificationPreference.kind],
          set: { inApp: sql`excluded.in_app`, email: sql`excluded.email` },
        });
    }
    return { ok: true as const, value: await preferencesOf(tx, actor) };
  });
}
