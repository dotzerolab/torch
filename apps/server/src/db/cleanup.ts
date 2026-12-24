// Housekeeping: rows that nothing reads any more. Sign-in tokens and sessions only ever grow otherwise, and an
// invitation that was never accepted is no use after its link is long dead. Accepted invitations stay: they are the
// record of who joined how.
import {
  attachment,
  handoffAttachment,
  idempotencyKey,
  importConnection,
  importItem,
  importRun,
  invite,
  loginToken,
  mcpCall,
  mcpGrant,
  memberToken,
  oauthCode,
  session,
} from '@torch/shared/db/schema';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { pruneEvents } from '../events/retention.ts';
import { stagingKeyOf } from '../files/keys.ts';
import type { FileStorage } from '../files/storage.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_EVERY_MS = 6 * 60 * 60 * 1000;

export type CleanupCounts = {
  loginTokens: number;
  sessions: number;
  invites: number;
  idempotencyKeys: number;
  pendingAttachments: number;
  pendingHandoffFiles: number;
  events: number;
  /** Rows of connected clients that ended: see `cleanupMcpAccess`. */
  mcpAccess: McpAccessCounts;
  /** Staging rows and ended runs of the import: see `cleanupImports`. */
  imports: ImportCleanupCounts;
};

export type ImportCleanupCounts = { items: number; runs: number };

export type McpAccessCounts = { codes: number; calls: number; tokens: number; grants: number };

/** How long an upload may stay unfinished before the row and any object are removed. */
export const PENDING_UPLOAD_MAX_AGE_MS = DAY_MS;
const ATTACHMENT_BATCH = 200;

/**
 * Deletes login tokens that expired over a day ago, sessions that expired or were revoked over 7 days ago, and
 * invitations that were never accepted and expired or were revoked over 30 days ago (their team rows go with them),
 * and idempotency keys older than 24 hours (a replay window, not a record), and, when `storage` is given, uploads that
 * stayed pending for over 24 hours (rows that queued a removal are among them, see files/attachments.ts) together with
 * their objects: a row goes only after its object did, so an object that cannot be removed now is tried again on the
 * next run, and outbox events older than 90 days (see events/retention.ts). `now` is a parameter so tests move the clock. Running it again at the same `now` deletes nothing.
 */
export async function cleanupExpiredRows(
  orm: Orm,
  now: Date,
  storage?: FileStorage,
): Promise<CleanupCounts> {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);

  const loginTokens = await orm.delete(loginToken).where(lt(loginToken.expiresAt, before(1)));
  const sessions = await orm
    .delete(session)
    .where(or(lt(session.expiresAt, before(7)), lt(session.revokedAt, before(7))));
  const invites = await orm
    .delete(invite)
    .where(
      and(
        isNull(invite.acceptedAt),
        or(lt(invite.expiresAt, before(30)), lt(invite.revokedAt, before(30))),
      ),
    );
  const idempotencyKeys = await orm
    .delete(idempotencyKey)
    .where(lt(idempotencyKey.createdAt, new Date(now.getTime() - DAY_MS)));
  const pendingAttachments = storage ? await removeStaleUploads(orm, now, storage) : 0;
  const pendingHandoffFiles = storage ? await removeStaleHandoffFiles(orm, now, storage) : 0;
  const events = await pruneEvents(orm, now);
  const mcpAccess = await cleanupMcpAccess(orm, now);
  const imports = await cleanupImports(orm, now);
  return {
    loginTokens: loginTokens.rowCount ?? 0,
    sessions: sessions.rowCount ?? 0,
    invites: invites.rowCount ?? 0,
    idempotencyKeys: idempotencyKeys.rowCount ?? 0,
    pendingAttachments,
    pendingHandoffFiles,
    events,
    mcpAccess,
    imports,
  };
}

const ENDED_RUN = ['done', 'failed', 'canceled'] as const;
const ACTIVE_RUN = ['queued', 'running', 'paused'] as const;
const IMPORT_ITEM_BATCH = 5000;

/**
 * What the import leaves behind, in the order that keeps each rule simple:
 * 1. A run that is queued, running or paused and has shown no sign of life for over 24 hours (its lease ran out that
 *    long ago, or it has no lease and was created that long ago) becomes `failed` with the code `idle`. The update
 *    checks the lease again itself, so a runner that renewed it in the meantime keeps its run.
 * 2. The staging rows of every run that has ended go, in batches (a run can stage a hundred thousand issues). The report
 *    notes and the run row stay.
 * 3. The sealed key of a connection goes once it is past its expiry, or the connection has ended. The key is also removed
 *    when an import ends and when it is disconnected; this is the net under both.
 * 4. A run that ended over 90 days ago goes with its notes, except the last finished import of each workspace and the
 *    dry run that any run that stays points to (deleting it would break the reference, and the report that people
 *    read before importing belongs to the import it led to). A run that is still active is never removed.
 * `items` counts the staging rows removed and `runs` the runs removed. Running it again at the same `now` removes nothing.
 */
export async function cleanupImports(
  orm: Orm,
  now: Date,
  opts: { batch?: number } = {},
): Promise<ImportCleanupCounts> {
  const batch = opts.batch ?? IMPORT_ITEM_BATCH;
  const before = (ms: number) => new Date(now.getTime() - ms);

  await orm
    .update(importRun)
    .set({ status: 'failed', errorCode: 'idle', finishedAt: now })
    .where(
      and(
        inArray(importRun.status, ACTIVE_RUN),
        lt(sql`coalesce(${importRun.leaseUntil}, ${importRun.createdAt})`, before(DAY_MS)),
      ),
    );

  let items = 0;
  for (;;) {
    const chunk = orm
      .select({ position: sql`ctid` })
      .from(importItem)
      .where(
        inArray(
          importItem.runId,
          orm
            .select({ id: importRun.id })
            .from(importRun)
            .where(inArray(importRun.status, ENDED_RUN)),
        ),
      )
      .limit(batch);
    const gone = await orm.delete(importItem).where(inArray(sql`ctid`, chunk));
    items += gone.rowCount ?? 0;
    if ((gone.rowCount ?? 0) < batch) break;
  }

  await orm
    .update(importConnection)
    .set({ keyCiphertext: null })
    .where(
      and(
        isNotNull(importConnection.keyCiphertext),
        or(lt(importConnection.expiresAt, now), isNotNull(importConnection.endedAt)),
      ),
    );

  const old = await orm
    .select({ id: importRun.id })
    .from(importRun)
    .where(
      and(
        inArray(importRun.status, ENDED_RUN),
        lt(sql`coalesce(${importRun.finishedAt}, ${importRun.createdAt})`, before(90 * DAY_MS)),
      ),
    );
  if (old.length === 0) return { items, runs: 0 };

  const lastImports = await orm
    .selectDistinctOn([importRun.workspaceId], { id: importRun.id })
    .from(importRun)
    .where(and(eq(importRun.kind, 'import'), eq(importRun.status, 'done')))
    .orderBy(importRun.workspaceId, desc(importRun.finishedAt), desc(importRun.createdAt));
  const removable = new Set(old.map((row) => row.id));
  for (const row of lastImports) removable.delete(row.id);

  // A run that stays keeps the dry run it points to. A dry run that stays could in turn point at another (not today),
  // so go on until nothing more is added.
  for (let changed = true; changed && removable.size > 0; ) {
    changed = false;
    const referenced = await orm
      .select({ id: importRun.dryRunId })
      .from(importRun)
      .where(and(isNotNull(importRun.dryRunId), notInArray(importRun.id, [...removable])));
    for (const { id } of referenced) {
      if (id && removable.delete(id)) changed = true;
    }
  }
  if (removable.size === 0) return { items, runs: 0 };

  try {
    const gone = await orm.delete(importRun).where(inArray(importRun.id, [...removable]));
    return { items, runs: gone.rowCount ?? 0 };
  } catch (error) {
    // A run that started pointing at one of these dry runs since it was read: the next pass sees it and keeps it.
    if (errorCode(error) === '23503') return { items, runs: 0 };
    throw error;
  }
}

/**
 * Rows of connected clients that nothing reads any more: authorization codes that expired over an hour ago, call rows
 * older than 90 days, access tokens that expired over a day ago, and personal tokens and connections that were revoked
 * or expired (whichever came first) over 90 days ago. The list in the settings shows ended rows for 90 days, so
 * nothing disappears from it early. A removed connection takes its access tokens and codes with it. A live token or
 * connection is never touched. `tokens` counts the rows removed by their own rule, not the ones that went with a grant.
 */
export async function cleanupMcpAccess(orm: Orm, now: Date): Promise<McpAccessCounts> {
  const before = (ms: number) => new Date(now.getTime() - ms);
  const codes = await orm.delete(oauthCode).where(lt(oauthCode.expiresAt, before(HOUR_MS)));
  const calls = await orm.delete(mcpCall).where(lt(mcpCall.createdAt, before(90 * DAY_MS)));
  // `least` ignores a null: a row never revoked ended when it expired.
  const tokens = await orm
    .delete(memberToken)
    .where(
      or(
        and(eq(memberToken.kind, 'oauth'), lt(memberToken.expiresAt, before(DAY_MS))),
        and(
          eq(memberToken.kind, 'personal'),
          sql`least(${memberToken.revokedAt}, ${memberToken.expiresAt}) < ${before(90 * DAY_MS)}`,
        ),
      ),
    );
  const grants = await orm
    .delete(mcpGrant)
    .where(sql`least(${mcpGrant.revokedAt}, ${mcpGrant.expiresAt}) < ${before(90 * DAY_MS)}`);
  return {
    codes: codes.rowCount ?? 0,
    calls: calls.rowCount ?? 0,
    tokens: tokens.rowCount ?? 0,
    grants: grants.rowCount ?? 0,
  };
}

/** Removes the objects (the staged one and the published key), then the row, of every upload that has been pending for over 24 hours; returns how many rows went. */
async function removeStaleUploads(orm: Orm, now: Date, storage: FileStorage): Promise<number> {
  const stale = await orm
    .select({
      id: attachment.id,
      workspaceId: attachment.workspaceId,
      storageKey: attachment.storageKey,
    })
    .from(attachment)
    .where(
      and(
        eq(attachment.status, 'pending'),
        lt(attachment.createdAt, new Date(now.getTime() - PENDING_UPLOAD_MAX_AGE_MS)),
      ),
    )
    .orderBy(asc(attachment.createdAt))
    .limit(ATTACHMENT_BATCH);

  let removed = 0;
  for (const row of stale) {
    try {
      await storage.remove(stagingKeyOf(row.workspaceId, row.id));
      await storage.remove(row.storageKey);
    } catch {
      continue; // the row stays, so the next run tries again
    }
    const gone = await orm
      .delete(attachment)
      .where(and(eq(attachment.id, row.id), eq(attachment.status, 'pending')));
    removed += gone.rowCount ?? 0;
  }
  return removed;
}

/**
 * The same for handoff files: a file that never became ready, or that a removal queued (handoff files pending since
 * the epoch), loses its staging key and its own key, then its row. A row that belongs to a handoff is never touched here
 * (a check of the table makes such a row ready), and neither is a ready one.
 */
async function removeStaleHandoffFiles(orm: Orm, now: Date, storage: FileStorage): Promise<number> {
  const stale = await orm
    .select({
      id: handoffAttachment.id,
      workspaceId: handoffAttachment.workspaceId,
      storageKey: handoffAttachment.storageKey,
    })
    .from(handoffAttachment)
    .where(
      and(
        eq(handoffAttachment.status, 'pending'),
        isNull(handoffAttachment.handoffId),
        lt(handoffAttachment.createdAt, new Date(now.getTime() - PENDING_UPLOAD_MAX_AGE_MS)),
      ),
    )
    .orderBy(asc(handoffAttachment.createdAt))
    .limit(ATTACHMENT_BATCH);

  let removed = 0;
  for (const row of stale) {
    try {
      await storage.remove(stagingKeyOf(row.workspaceId, row.id));
      await storage.remove(row.storageKey);
    } catch {
      continue; // the row stays, so the next run tries again
    }
    const gone = await orm
      .delete(handoffAttachment)
      .where(
        and(
          eq(handoffAttachment.id, row.id),
          eq(handoffAttachment.status, 'pending'),
          isNull(handoffAttachment.handoffId),
        ),
      );
    removed += gone.rowCount ?? 0;
  }
  return removed;
}

/** The SQLSTATE of a database error: `code` on the error or on the pg error that Drizzle wraps as its cause. */
function errorCode(error: unknown): string {
  for (const candidate of [error, (error as { cause?: unknown } | undefined)?.cause]) {
    const code = (candidate as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string') return code;
  }
  return '';
}

/**
 * Runs the cleanup now and every 6 hours. The timer is unref'd (it never keeps the process alive), a run that fails
 * is logged by error name and code only (the message of a database error carries the SQL), and the next one still
 * happens. Logs counts, never rows. Returns the function that stops it.
 */
export function startCleanupSchedule(
  orm: Orm,
  opts: {
    now?: () => Date;
    log?: (line: string) => void;
    everyMs?: number;
    /** Object storage, when attachments are on: unfinished uploads are removed with their objects. */
    storage?: FileStorage;
  } = {},
): () => void {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => console.info(line));
  let running = false;

  async function run() {
    if (running) return;
    running = true;
    try {
      const counts = await cleanupExpiredRows(orm, now(), opts.storage);
      log(
        `cleanup removed login tokens: ${counts.loginTokens}, sessions: ${counts.sessions}, invites: ${counts.invites}, idempotency keys: ${counts.idempotencyKeys}, unfinished uploads: ${counts.pendingAttachments}, unfinished handoff files: ${counts.pendingHandoffFiles}, mcp codes: ${counts.mcpAccess.codes}, calls: ${counts.mcpAccess.calls}, tokens: ${counts.mcpAccess.tokens}, grants: ${counts.mcpAccess.grants}, import rows: ${counts.imports.items}, runs: ${counts.imports.runs}`,
      );
    } catch (error) {
      console.error(
        'cleanup failed:',
        error instanceof Error ? error.name : 'unknown',
        errorCode(error),
      );
    } finally {
      running = false;
    }
  }

  void run();
  const timer = setInterval(() => void run(), opts.everyMs ?? RUN_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
