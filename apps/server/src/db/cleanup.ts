// Housekeeping: rows that nothing reads any more. Sign-in tokens and sessions only ever grow otherwise, and an
// invitation that was never accepted is no use after its link is long dead. Accepted invitations stay: they are the
// record of who joined how.
import {
  attachment,
  handoffAttachment,
  idempotencyKey,
  invite,
  loginToken,
  mcpCall,
  mcpGrant,
  memberToken,
  oauthCode,
  session,
} from '@torch/shared/db/schema';
import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm';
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
};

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
  return {
    loginTokens: loginTokens.rowCount ?? 0,
    sessions: sessions.rowCount ?? 0,
    invites: invites.rowCount ?? 0,
    idempotencyKeys: idempotencyKeys.rowCount ?? 0,
    pendingAttachments,
    pendingHandoffFiles,
    events,
    mcpAccess,
  };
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
        `cleanup removed login tokens: ${counts.loginTokens}, sessions: ${counts.sessions}, invites: ${counts.invites}, idempotency keys: ${counts.idempotencyKeys}, unfinished uploads: ${counts.pendingAttachments}, unfinished handoff files: ${counts.pendingHandoffFiles}, mcp codes: ${counts.mcpAccess.codes}, calls: ${counts.mcpAccess.calls}, tokens: ${counts.mcpAccess.tokens}, grants: ${counts.mcpAccess.grants}`,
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
