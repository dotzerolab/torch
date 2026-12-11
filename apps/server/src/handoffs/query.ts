// Reading handoffs (spec §6, §7): the Inbox, what I sent, one handoff, taking it, and its reply thread. Every read goes
// through `canReadHandoff`: a handoff the viewer is not a party to is `404 not_found`, the same answer as an id that
// does not exist, whatever their role. Recipients read only released, uncanceled handoffs.
import { type HandoffRow, handoff, handoffRecipient } from '@torch/shared/db/schema';
import { type Actor, canReadHandoff, type HandoffAccess } from '@torch/shared/permissions';
import { and, desc, eq, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import { type HandoffDto, loadHandoffDtos } from './dto.ts';
import { type HandoffResult, refuse } from './errors.ts';
import { recordHandoffEvent } from './events.ts';

export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 100;
const MAX_THREAD_DEPTH = 50;
const MAX_THREAD_SIZE = 500;
const OPEN_STATUSES = ['new', 'downloaded', 'working'] as const;

type Db = Orm | Tx;
type Clock = { now?: () => Date };

export type Page = { handoffs: HandoffDto[]; nextCursor: string | null };
export type PageOptions = { includeClosed?: boolean; cursor?: string; limit?: number };

/** A handoff row and what the permission rules need of it, or null when the id is not in the actor's workspace. */
export async function loadHandoffAccess(
  db: Db,
  actor: Actor,
  id: string,
  opts: { lock?: boolean } = {},
): Promise<{ row: HandoffRow; access: HandoffAccess } | null> {
  if (!isUuid(id)) return null;
  const query = db
    .select()
    .from(handoff)
    .where(and(eq(handoff.workspaceId, actor.workspaceId), eq(handoff.id, id)));
  const [row] = await (opts.lock ? query.for('update') : query);
  if (!row) return null;
  const recipients = await db
    .select({ memberId: handoffRecipient.memberId })
    .from(handoffRecipient)
    .where(
      and(eq(handoffRecipient.workspaceId, actor.workspaceId), eq(handoffRecipient.handoffId, id)),
    );
  return {
    row,
    access: {
      workspaceId: row.workspaceId,
      senderId: row.senderId,
      recipientIds: recipients.map((r) => r.memberId),
      released: row.releasedAt !== null,
      canceled: row.canceledAt !== null,
    },
  };
}

/** A handoff the actor may read, or the 404 to answer. */
export async function readableHandoff(
  db: Db,
  actor: Actor,
  id: string,
  opts: { lock?: boolean } = {},
) {
  const found = await loadHandoffAccess(db, actor, id, opts);
  return found && canReadHandoff(actor, found.access) ? found : null;
}

// A cursor is the creation time of the last handoff of a page, with microseconds (a JavaScript Date keeps
// milliseconds only), and its id. Opaque to callers.
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const encodeCursor = (stamp: string, id: string) =>
  Buffer.from(`${stamp}|${id}`, 'utf8').toString('base64url');

function decodeCursor(cursor: string): { stamp: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  const [stamp, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !stamp || !id || !STAMP.test(stamp) || !isUuid(id)) return null;
  return { stamp, id };
}

async function page(
  orm: Orm,
  actor: ClientActor,
  opts: PageOptions,
  scope: (cursor: { stamp: string; id: string } | null) => { where: SQL[] },
  join: 'inbox' | 'sent',
): Promise<HandoffResult<Page>> {
  const limit = opts.limit ?? DEFAULT_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    return refuse('invalid_input', 400, { message: `limit must be 1 to ${MAX_PAGE}.` });
  }
  const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
  if (opts.cursor !== undefined && !cursor) {
    return refuse('invalid_input', 400, { message: 'The cursor is not valid.' });
  }
  const { where } = scope(cursor);
  const base = orm
    .select({
      id: handoff.id,
      stamp: sql<string>`to_char(${handoff.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(handoff);
  const rows = await (join === 'inbox'
    ? base.innerJoin(
        handoffRecipient,
        and(
          eq(handoffRecipient.workspaceId, handoff.workspaceId),
          eq(handoffRecipient.handoffId, handoff.id),
        ),
      )
    : base
  )
    .where(and(...where))
    .orderBy(desc(handoff.createdAt), desc(handoff.id))
    .limit(limit + 1);
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return {
    ok: true,
    value: {
      handoffs: await loadHandoffDtos(
        orm,
        actor,
        shown.map((row) => row.id),
      ),
      nextCursor: rows.length > limit && last ? encodeCursor(last.stamp, last.id) : null,
    },
  };
}

const before = (cursor: { stamp: string; id: string } | null): SQL | undefined =>
  cursor
    ? sql`(${handoff.createdAt}, ${handoff.id}) < (${cursor.stamp}::timestamptz, ${cursor.id}::uuid)`
    : undefined;

/**
 * What was sent to the actor: released, not canceled, open (new, downloaded or working) unless `includeClosed`, newest
 * first, 50 a page (100 at most).
 */
export function listInbox(
  orm: Orm,
  actor: ClientActor,
  opts: PageOptions = {},
): Promise<HandoffResult<Page>> {
  return page(
    orm,
    actor,
    opts,
    (cursor) => ({
      where: [
        eq(handoff.workspaceId, actor.workspaceId),
        eq(handoffRecipient.memberId, actor.memberId),
        isNotNull(handoff.releasedAt),
        isNull(handoff.canceledAt),
        ...(opts.includeClosed ? [] : [inArray(handoffRecipient.status, [...OPEN_STATUSES])]),
        ...(before(cursor) ? [before(cursor) as SQL] : []),
      ],
    }),
    'inbox',
  );
}

/**
 * What the actor sent, unreleased ones included (with `releaseAt`, for the undo countdown). Open means at least one
 * recipient has not closed it; a canceled handoff and one every recipient closed need `includeClosed`.
 */
export function listSent(
  orm: Orm,
  actor: ClientActor,
  opts: PageOptions = {},
): Promise<HandoffResult<Page>> {
  const open = sql`${handoff.canceledAt} is null and exists (
    select 1 from handoff_recipient r
     where r.workspace_id = ${handoff.workspaceId} and r.handoff_id = ${handoff.id} and r.status <> 'done')`;
  return page(
    orm,
    actor,
    opts,
    (cursor) => ({
      where: [
        eq(handoff.workspaceId, actor.workspaceId),
        eq(handoff.senderId, actor.memberId),
        ...(opts.includeClosed ? [] : [open]),
        ...(before(cursor) ? [before(cursor) as SQL] : []),
      ],
    }),
    'sent',
  );
}

/** One handoff, no side effect. */
export async function getHandoff(
  orm: Orm,
  actor: ClientActor,
  id: string,
): Promise<HandoffResult<HandoffDto>> {
  const found = await readableHandoff(orm, actor, id);
  if (!found) return refuse('not_found', 404);
  const [dto] = await loadHandoffDtos(orm, actor, [id]);
  return dto ? { ok: true, value: dto } : refuse('not_found', 404);
}

/**
 * Opens a handoff to work on it: the same answer as `getHandoff`, and the actor's own recipient row moves from `new` to
 * `downloaded` once. It never lowers a later step, and the sender taking it changes nothing.
 */
export async function takeHandoff(
  orm: Orm,
  actor: ClientActor,
  id: string,
  opts: Clock = {},
): Promise<HandoffResult<HandoffDto>> {
  const now = (opts.now ?? (() => new Date()))();
  return orm.transaction(async (tx) => {
    const found = await readableHandoff(tx, actor, id);
    if (!found) return refuse('not_found', 404);
    await markDownloaded(tx, actor, id, now);
    const [dto] = await loadHandoffDtos(tx, actor, [id]);
    return dto ? { ok: true as const, value: dto } : refuse('not_found', 404);
  });
}

/**
 * The actor's own recipient row moves from `new` to `downloaded`, once, with its event. It never lowers a later step, and
 * the sender (who has no recipient row) changes nothing. The caller has checked that the actor may read the handoff.
 */
export async function markDownloaded(tx: Tx, actor: ClientActor, id: string, now: Date) {
  const [mine] = await tx
    .select()
    .from(handoffRecipient)
    .where(and(eq(handoffRecipient.handoffId, id), eq(handoffRecipient.memberId, actor.memberId)))
    .for('update');
  if (mine?.status !== 'new') return;
  await tx
    .update(handoffRecipient)
    .set({ status: 'downloaded', statusChangedAt: now, downloadedAt: now })
    .where(and(eq(handoffRecipient.handoffId, id), eq(handoffRecipient.memberId, actor.memberId)));
  await recordHandoffEvent(tx, actor, {
    type: 'handoff.recipient_status_changed',
    handoffId: id,
    recipientId: actor.memberId,
    from: 'new',
    to: 'downloaded',
  });
}

type IdRow = { id: string };

/**
 * The reply thread of a handoff the actor reads: the root (up to 50 hops up), then every reply under it (up to 50
 * levels, 500 in all), oldest first, and only the messages the actor is a party to. A link that is gone (a withdrawn
 * handoff clears the links to it) ends the walk there, and the rest of the thread is still returned.
 */
export async function getThread(
  orm: Orm,
  actor: ClientActor,
  id: string,
): Promise<HandoffResult<{ handoffs: HandoffDto[] }>> {
  if (!(await readableHandoff(orm, actor, id))) return refuse('not_found', 404);
  const workspaceId = actor.workspaceId;
  const up = await orm.execute<IdRow>(sql`
    with recursive up as (
      select id, reply_to_id, 0 as depth from handoff where workspace_id = ${workspaceId} and id = ${id}
      union all
      select h.id, h.reply_to_id, up.depth + 1
        from handoff h join up on h.id = up.reply_to_id
       where h.workspace_id = ${workspaceId} and up.depth < ${MAX_THREAD_DEPTH})
    select id from up order by depth desc limit 1`);
  const rootId = up.rows[0]?.id ?? id;
  const down = await orm.execute<IdRow>(sql`
    with recursive down as (
      select id, 0 as depth from handoff where workspace_id = ${workspaceId} and id = ${rootId}
      union all
      select h.id, down.depth + 1
        from handoff h join down on h.reply_to_id = down.id
       where h.workspace_id = ${workspaceId} and down.depth < ${MAX_THREAD_DEPTH})
    select id from down limit ${MAX_THREAD_SIZE}`);

  const nodeIds = down.rows.map((row) => row.id);
  const rows = await orm
    .select()
    .from(handoff)
    .where(and(eq(handoff.workspaceId, workspaceId), inArray(handoff.id, nodeIds)));
  const recipients = await orm
    .select({ handoffId: handoffRecipient.handoffId, memberId: handoffRecipient.memberId })
    .from(handoffRecipient)
    .where(
      and(
        eq(handoffRecipient.workspaceId, workspaceId),
        inArray(handoffRecipient.handoffId, nodeIds),
      ),
    );
  const readable = rows.filter((row) =>
    canReadHandoff(actor, {
      workspaceId: row.workspaceId,
      senderId: row.senderId,
      recipientIds: recipients.filter((r) => r.handoffId === row.id).map((r) => r.memberId),
      released: row.releasedAt !== null,
      canceled: row.canceledAt !== null,
    }),
  );
  readable.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.number - b.number);
  return {
    ok: true,
    value: {
      handoffs: await loadHandoffDtos(
        orm,
        actor,
        readable.map((node) => node.id),
      ),
    },
  };
}
