// Files of a handoff (spec §7, §16): a person stages files first and attaches them when they send. The bytes never pass
// this server. `initHandoffFile` stores a pending row and hands the browser a presigned POST whose policy pins a STAGING
// key, the fixed type `application/octet-stream` (the client's type is never used) and an upper bound on the size;
// `completeHandoffFile` has the storage copy the staged object to the row's own key, checks that copy against what was
// declared (the size EXACTLY) and publishes the row.
//
// Why a copy: a presigned POST can be used again until it expires, so whatever it names can change after it was
// verified. The browser can only ever write the staging key; each complete attempt copies to a key of its own, written
// by the server alone, and the row is published by pointing it at the winning attempt's key, so what was verified is
// what is published and never changes afterwards. The storage is never spoken to inside a transaction: complete checks who may,
// leaves the transaction, talks to the storage, then opens a second one to lock, re-check and publish.
//
// An object is never removed before the database says it should be: a removal turns the row into a "queued removal"
// (pending, created at the epoch, so the 24-hour rule of the cleanup job picks it up), then removes the objects and the
// row after the commit; if that fails the cleanup job finishes it. No function here logs, or puts in an answer, a key,
// a URL or a path.
import { type HandoffAttachmentRow, handoffAttachment, member } from '@torch/shared/db/schema';
import {
  foldPathKey,
  handoffFileInitInput,
  MAX_FILES_PER_HANDOFF,
  safeRelativePath,
} from '@torch/shared/mutations/handoff-file';
import { canUploadHandoffFile } from '@torch/shared/permissions';
import { and, count, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { PENDING_UPLOAD_MAX_AGE_MS } from '../../db/cleanup.ts';
import type { Orm, Tx } from '../../db.ts';
import { handoffAttemptKeyOf, handoffFinalKeyOf, stagingKeyOf } from '../../files/keys.ts';
import type { FileStorage, UploadRequest } from '../../files/storage.ts';
import { currentActor } from '../../permissions/current-actor.ts';
import type { ClientActor } from '../../permissions/load-actor.ts';
import { isUuid } from '../../util/uuid.ts';
import {
  failureOf,
  type HandoffResult,
  IssueRefusal,
  invalidInput,
  refusal,
  refuse,
} from '../errors.ts';
import { type HandoffFileDto, toHandoffFileDto } from './dto.ts';
import type { HandoffLimits } from './limits.ts';

export type { HandoffFileDto };

/** A signed upload request is good for this long. */
export const HANDOFF_UPLOAD_LIFETIME_SECONDS = 900;
/** Uploads one person may have open (pending, not yet verified) at the same time. */
export const MAX_OPEN_HANDOFF_UPLOADS = 50;
/** The created-at of a row that queued its own removal: older than any limit, so the next cleanup run takes it. */
const QUEUED_AT = new Date(0);

type Clock = { now?: () => Date };
const nowOf = (opts: Clock) => (opts.now ?? (() => new Date()))();
const staleBefore = (now: Date) => new Date(now.getTime() - PENDING_UPLOAD_MAX_AGE_MS);
const isStale = (row: HandoffAttachmentRow, now: Date) =>
  row.status === 'pending' && row.createdAt < staleBefore(now);

/** The uploader as the database says now: still active, a person, and allowed to stage files. */
async function requireUploader(tx: Tx, requested: ClientActor): Promise<void> {
  const fresh = await currentActor(tx, requested);
  if (!fresh) throw refusal('unauthenticated', 401);
  const [who] = await tx
    .select({ kind: member.kind, deactivatedAt: member.deactivatedAt })
    .from(member)
    .where(and(eq(member.workspaceId, fresh.workspaceId), eq(member.id, fresh.memberId)));
  if (
    !who ||
    !canUploadHandoffFile(fresh, { kind: who.kind, deactivated: who.deactivatedAt !== null })
  ) {
    throw refusal('forbidden', 403);
  }
}

/** Runs a transaction whose refusals (thrown) come back as a returned failure. */
async function guarded<T>(run: () => Promise<HandoffResult<T>>): Promise<HandoffResult<T>> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}

const lockFile = async (tx: Tx, workspaceId: string, id: string) =>
  (
    await tx
      .select()
      .from(handoffAttachment)
      .where(and(eq(handoffAttachment.workspaceId, workspaceId), eq(handoffAttachment.id, id)))
      .for('no key update')
  )[0];

/** Turns a row into a queued removal: pending, as old as can be, never counted, never completable. */
const queueRemoval = (tx: Tx, row: HandoffAttachmentRow) =>
  tx
    .update(handoffAttachment)
    .set({ status: 'pending', readyAt: null, createdAt: QUEUED_AT })
    .where(
      and(eq(handoffAttachment.workspaceId, row.workspaceId), eq(handoffAttachment.id, row.id)),
    );

/**
 * After the commit: removes the staged object (it may have been sent again), then the published one, then the row. A
 * failure leaves the queued row for the cleanup job, which removes both keys again.
 */
async function finishRemoval(
  orm: Orm,
  storage: FileStorage,
  row: HandoffAttachmentRow,
): Promise<void> {
  try {
    await storage.remove(stagingKeyOf(row.workspaceId, row.id));
    await storage.remove(row.storageKey);
    await orm
      .delete(handoffAttachment)
      .where(
        and(
          eq(handoffAttachment.workspaceId, row.workspaceId),
          eq(handoffAttachment.id, row.id),
          eq(handoffAttachment.status, 'pending'),
          isNull(handoffAttachment.handoffId),
        ),
      );
  } catch {
    // The queued row stays; the next cleanup run removes the objects and the row.
  }
}

const storageUnavailable = () => refuse('storage_unavailable', 503);

/**
 * Starts an upload: validates what the browser declares, stores a pending staged row and returns the presigned request
 * the browser sends the file with. The limits are the person's, counted under a lock of their own so two parallel calls
 * cannot both take the last room: at most 50 open uploads, at most 1000 staged files and at most `maxTotalBytes` of
 * staged bytes (uploads pending for over 24 hours count for none). Presigning happens after the transaction.
 */
export async function initHandoffFile(
  orm: Orm,
  storage: FileStorage,
  requested: ClientActor,
  input: unknown,
  limits: HandoffLimits,
  opts: Clock = {},
): Promise<HandoffResult<{ file: HandoffFileDto; upload: UploadRequest }>> {
  const parsed = handoffFileInitInput.safeParse(input);
  if (!parsed.success) {
    const raw = (input ?? {}) as Record<string, unknown>;
    if (
      typeof raw.size === 'number' &&
      Number.isInteger(raw.size) &&
      raw.size > limits.maxFileBytes
    ) {
      return refuse('file_too_large', 413, { details: { maxBytes: limits.maxFileBytes } });
    }
    return invalidInput(parsed.error);
  }
  const data = parsed.data;
  const path = safeRelativePath(data.path);
  if (!path.ok) {
    return refuse('invalid_input', 400, {
      message: 'path: not a valid relative path.',
      details: { reason: path.reason },
    });
  }
  if (data.size > limits.maxFileBytes) {
    return refuse('file_too_large', 413, { details: { maxBytes: limits.maxFileBytes } });
  }
  const now = nowOf(opts);

  const created = await guarded(() =>
    orm.transaction(async (tx) => {
      await requireUploader(tx, requested);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`handoff-file:${requested.memberId}`}, 0))`,
      );

      const mine = and(
        eq(handoffAttachment.workspaceId, requested.workspaceId),
        eq(handoffAttachment.uploaderId, requested.memberId),
        isNull(handoffAttachment.handoffId),
      );
      const live = or(
        eq(handoffAttachment.status, 'ready'),
        gt(handoffAttachment.createdAt, staleBefore(now)),
      );
      const [totals] = await tx
        .select({
          files: count(),
          bytes: sql<number>`coalesce(sum(${handoffAttachment.sizeBytes}), 0)::float8`,
          open: sql<number>`count(*) filter (where ${handoffAttachment.status} = 'pending')::int`,
        })
        .from(handoffAttachment)
        .where(and(mine, live));
      if ((totals?.open ?? 0) >= MAX_OPEN_HANDOFF_UPLOADS) throw refusal('rate_limited', 429);
      if ((totals?.files ?? 0) >= MAX_FILES_PER_HANDOFF) throw refusal('too_many_attachments', 409);
      if ((totals?.bytes ?? 0) + data.size > limits.maxTotalBytes) {
        throw refusal('file_too_large', 413, { details: { maxBytes: limits.maxTotalBytes } });
      }

      const id = crypto.randomUUID();
      const [row] = await tx
        .insert(handoffAttachment)
        .values({
          id,
          workspaceId: requested.workspaceId,
          handoffId: null,
          uploaderId: requested.memberId,
          path: path.path,
          pathKey: foldPathKey(path.path),
          sizeBytes: data.size,
          storageKey: handoffFinalKeyOf(requested.workspaceId, id),
          status: 'pending',
          createdAt: now,
        })
        .returning();
      if (!row) throw new Error('handoff file insert returned no row');
      return { ok: true as const, value: row };
    }),
  );
  if (!created.ok) return created;
  const row = created.value;

  let upload: UploadRequest;
  try {
    upload = await storage.presignUpload({
      key: stagingKeyOf(row.workspaceId, row.id),
      // The server decides the type: whatever the browser said is ignored.
      contentType: row.contentType,
      size: row.sizeBytes,
      expiresInSeconds: HANDOFF_UPLOAD_LIFETIME_SECONDS,
    });
  } catch {
    // A failed presign is not a file: nothing was written to the storage yet.
    await orm.delete(handoffAttachment).where(eq(handoffAttachment.id, row.id));
    return storageUnavailable();
  }
  return { ok: true, value: { file: toHandoffFileDto(row), upload } };
}

/** What the check of a copied file found: it holds what was declared, it does not, or there was nothing to check. */
type Verdict = 'ok' | 'rejected' | 'missing';

/**
 * Has the storage copy the staged object to this attempt's own key, then checks that copy: size exactly, stored type.
 * The copy is made for one attempt and nothing else writes its key.
 */
async function copyAndVerify(
  storage: FileStorage,
  row: HandoffAttachmentRow,
  attemptKey: string,
): Promise<Verdict> {
  const copied = await storage.copy(stagingKeyOf(row.workspaceId, row.id), attemptKey);
  if (!copied) return 'missing';
  const head = await storage.head(attemptKey);
  if (!head) return 'missing';
  const storedType = head.contentType?.trim().toLowerCase() ?? null;
  return head.size === row.sizeBytes && storedType === row.contentType ? 'ok' : 'rejected';
}

/**
 * Verifies the uploaded file against what was declared and publishes the row. Only the uploader completes: anybody
 * else gets 404. A file whose size is not exactly the declared one, or whose stored type is not the fixed one, is
 * removed with its row and answers 422 `file_rejected`; a missing object answers the same and leaves the row pending,
 * so the upload can be sent again. Doing it twice changes nothing.
 *
 * Each attempt copies to a key of its own and the row is published by pointing it at that key, only while it is still
 * pending. The presigned request stays valid for a while, so the staging key can be written again at any time; whatever
 * a later or concurrent attempt copies lands on its own key and is removed unless it won. A published file never
 * changes, and a ready row is never queued for removal here.
 */
export async function completeHandoffFile(
  orm: Orm,
  storage: FileStorage,
  requested: ClientActor,
  fileId: string,
  opts: Clock = {},
): Promise<HandoffResult<HandoffFileDto>> {
  if (!isUuid(fileId)) return refuse('not_found', 404);
  const now = nowOf(opts);

  const mayComplete = (row: HandoffAttachmentRow | undefined): HandoffAttachmentRow => {
    if (!row || row.uploaderId !== requested.memberId || isStale(row, now)) {
      throw refusal('not_found', 404);
    }
    return row;
  };

  // 1. Who may, and is there anything to verify.
  const gate = await guarded(() =>
    orm.transaction(async (tx) => {
      await requireUploader(tx, requested);
      const row = mayComplete(await lockFile(tx, requested.workspaceId, fileId));
      return { ok: true as const, value: row };
    }),
  );
  if (!gate.ok) return gate;
  if (gate.value.status === 'ready') return { ok: true, value: toHandoffFileDto(gate.value) };
  const pending = gate.value;

  // 2. The storage: copy to this attempt's own key, then check the copy.
  const attemptKey = handoffAttemptKeyOf(pending.workspaceId, pending.id, crypto.randomUUID());
  const dropAttempt = () => storage.remove(attemptKey).catch(() => {});
  let verdict: Verdict;
  try {
    verdict = await copyAndVerify(storage, pending, attemptKey);
  } catch {
    return storageUnavailable();
  }
  if (verdict === 'missing') {
    await dropAttempt();
    return refuse('file_rejected', 422, { message: 'The file has not been uploaded.' });
  }

  // 3. Lock, check again, publish or discard. Only a row that is still pending is changed.
  let published = false;
  let discarded: HandoffAttachmentRow | undefined;
  const result = await guarded(() =>
    orm.transaction(async (tx) => {
      await requireUploader(tx, requested);
      const row = mayComplete(await lockFile(tx, requested.workspaceId, fileId));
      // Another attempt won: its object is the published one and stays untouched; this attempt's copy goes.
      if (row.status === 'ready') return { ok: true as const, value: toHandoffFileDto(row) };
      if (verdict === 'rejected') {
        await queueRemoval(tx, row);
        discarded = row;
        // Returned, not thrown: the queued removal must commit.
        return refuse('file_rejected', 422);
      }
      const [updated] = await tx
        .update(handoffAttachment)
        .set({ status: 'ready', readyAt: sql`clock_timestamp()`, storageKey: attemptKey })
        .where(
          and(
            eq(handoffAttachment.workspaceId, row.workspaceId),
            eq(handoffAttachment.id, row.id),
            eq(handoffAttachment.status, 'pending'),
          ),
        )
        .returning();
      if (!updated) throw new Error('handoff file update returned no row');
      published = true;
      return { ok: true as const, value: toHandoffFileDto(updated) };
    }),
  );

  if (published) {
    // The staged copy has done its job. If this fails, the bucket expires it.
    await storage.remove(stagingKeyOf(pending.workspaceId, pending.id)).catch(() => {});
    return result;
  }
  // Not published: this attempt's copy is nobody's (the row is ready under another key, queued, or gone).
  await dropAttempt();
  if (discarded) await finishRemoval(orm, storage, discarded);
  return result;
}

/**
 * Removes a staged file (one that belongs to no handoff yet): its uploader only, anyone else and a file already in a
 * handoff get 404. The row stops counting at once; the objects follow right after the commit, and the cleanup job
 * finishes the job if the storage was not reachable.
 */
export async function removeStagedFile(
  orm: Orm,
  storage: FileStorage,
  requested: ClientActor,
  fileId: string,
  opts: Clock = {},
): Promise<HandoffResult<null>> {
  if (!isUuid(fileId)) return refuse('not_found', 404);
  const now = nowOf(opts);
  let removed: HandoffAttachmentRow | undefined;
  const result = await guarded(() =>
    orm.transaction(async (tx) => {
      await requireUploader(tx, requested);
      const row = await lockFile(tx, requested.workspaceId, fileId);
      if (
        !row ||
        row.uploaderId !== requested.memberId ||
        row.handoffId !== null ||
        isStale(row, now)
      ) {
        throw refusal('not_found', 404);
      }
      await queueRemoval(tx, row);
      removed = row;
      return { ok: true as const, value: null };
    }),
  );
  if (result.ok && removed) await finishRemoval(orm, storage, removed);
  return result;
}
