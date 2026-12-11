// Reading the files of a handoff (spec §7, §16): the list (database only), one signed download URL, and the manifest of a
// whole handoff (one URL per file, which the browser zips). The bytes never pass this server: a URL is minted after the
// permission check, lives 10 minutes, forces a download of `application/octet-stream` (never shown inside a page) and is
// never stored or logged. Reads are for the parties of a handoff that is released and not canceled, whatever their role:
// an owner or an admin who is not a party gets 404, like an id that does not exist.
import { type HandoffAttachmentRow, handoffAttachment } from '@torch/shared/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import type { Orm, Tx } from '../../db.ts';
import type { FileStorage } from '../../files/storage.ts';
import { currentActor } from '../../permissions/current-actor.ts';
import type { ClientActor } from '../../permissions/load-actor.ts';
import { isUuid } from '../../util/uuid.ts';
import { failureOf, type HandoffResult, IssueRefusal, refusal, refuse } from '../errors.ts';
import { markDownloaded, readableHandoff } from '../query.ts';
import { HANDOFF_FILE_TYPE, type HandoffFileDto, toHandoffFileDto } from './dto.ts';

/** A signed download URL is good for this long. */
export const HANDOFF_DOWNLOAD_LIFETIME_SECONDS = 600;

type Clock = { now?: () => Date };
const nowOf = (opts: Clock) => (opts.now ?? (() => new Date()))();

/** The actor as the database says now, and a handoff they may read that is released and not canceled; else a 404. */
async function readableOpenHandoff(tx: Tx, requested: ClientActor, handoffId: string) {
  const actor = await currentActor(tx, requested);
  if (!actor) throw refusal('unauthenticated', 401);
  const found = await readableHandoff(tx, actor, handoffId);
  if (!found || found.row.releasedAt === null || found.row.canceledAt !== null) {
    throw refusal('not_found', 404);
  }
  return { actor, found };
}

async function guarded<T>(run: () => Promise<T>): Promise<HandoffResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof IssueRefusal) return failureOf(error.error);
    throw error;
  }
}

const fileNameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const sign = (storage: FileStorage, file: HandoffAttachmentRow) =>
  storage.presignDownload({
    key: file.storageKey,
    fileName: fileNameOf(file.path),
    contentType: HANDOFF_FILE_TYPE,
    inline: false,
    expiresInSeconds: HANDOFF_DOWNLOAD_LIFETIME_SECONDS,
  });

/** The files of a handoff the actor may read (the sender at every stage, a recipient once it is released), by path. */
export async function listHandoffFiles(
  orm: Orm,
  requested: ClientActor,
  handoffId: string,
): Promise<HandoffResult<HandoffFileDto[]>> {
  if (!isUuid(handoffId)) return refuse('not_found', 404);
  return guarded(() =>
    orm.transaction(async (tx) => {
      const actor = await currentActor(tx, requested);
      if (!actor) throw refusal('unauthenticated', 401);
      if (!(await readableHandoff(tx, actor, handoffId))) throw refusal('not_found', 404);
      const rows = await tx
        .select()
        .from(handoffAttachment)
        .where(
          and(
            eq(handoffAttachment.workspaceId, actor.workspaceId),
            eq(handoffAttachment.handoffId, handoffId),
            eq(handoffAttachment.status, 'ready'),
          ),
        )
        .orderBy(asc(handoffAttachment.pathKey), asc(handoffAttachment.id));
      return rows.map(toHandoffFileDto);
    }),
  );
}

/**
 * A ready file of a handoff that the actor may read now (a party, the handoff released and not canceled), or the refusal.
 * An id that does not exist, a file of another workspace, a handoff the actor is not a party to and one that is not open
 * are the same 404.
 */
export async function findReadableFile(
  orm: Orm,
  requested: ClientActor,
  fileId: string,
): Promise<HandoffResult<HandoffAttachmentRow>> {
  if (!isUuid(fileId)) return refuse('not_found', 404);
  return guarded(() =>
    orm.transaction(async (tx) => {
      const actor = await currentActor(tx, requested);
      if (!actor) throw refusal('unauthenticated', 401);
      const [file] = await tx
        .select()
        .from(handoffAttachment)
        .where(
          and(
            eq(handoffAttachment.workspaceId, actor.workspaceId),
            eq(handoffAttachment.id, fileId),
            eq(handoffAttachment.status, 'ready'),
          ),
        );
      if (!file?.handoffId) throw refusal('not_found', 404);
      await readableOpenHandoff(tx, requested, file.handoffId);
      return file;
    }),
  );
}

/** A signed URL for one file of a handoff: 10 minutes, a download of `application/octet-stream`. */
export async function getHandoffFileUrl(
  orm: Orm,
  storage: FileStorage,
  requested: ClientActor,
  fileId: string,
  opts: Clock = {},
): Promise<HandoffResult<{ url: string; expiresAt: string }>> {
  const now = nowOf(opts);
  const found = await findReadableFile(orm, requested, fileId);
  if (!found.ok) return found;
  try {
    const url = await sign(storage, found.value);
    return {
      ok: true,
      value: {
        url,
        expiresAt: new Date(now.getTime() + HANDOFF_DOWNLOAD_LIFETIME_SECONDS * 1000).toISOString(),
      },
    };
  } catch {
    return refuse('storage_unavailable', 503);
  }
}

export type DownloadManifest = {
  files: { id: string; path: string; size: number; url: string }[];
  totalBytes: number;
};

/**
 * One URL per file, valid 10 minutes, for a handoff the actor may read. It is a take: the actor's own recipient row moves
 * from `new` to `downloaded` (the sender changes nothing), after the URLs were minted.
 */
export async function getDownloadManifest(
  orm: Orm,
  storage: FileStorage,
  requested: ClientActor,
  handoffId: string,
  opts: Clock = {},
): Promise<HandoffResult<DownloadManifest>> {
  if (!isUuid(handoffId)) return refuse('not_found', 404);
  const now = nowOf(opts);
  const found = await guarded(() =>
    orm.transaction(async (tx) => {
      const { actor } = await readableOpenHandoff(tx, requested, handoffId);
      return tx
        .select()
        .from(handoffAttachment)
        .where(
          and(
            eq(handoffAttachment.workspaceId, actor.workspaceId),
            eq(handoffAttachment.handoffId, handoffId),
            eq(handoffAttachment.status, 'ready'),
          ),
        )
        .orderBy(asc(handoffAttachment.pathKey), asc(handoffAttachment.id));
    }),
  );
  if (!found.ok) return found;

  let files: DownloadManifest['files'];
  try {
    files = await Promise.all(
      found.value.map(async (file) => ({
        id: file.id,
        path: file.path,
        size: file.sizeBytes,
        url: await sign(storage, file),
      })),
    );
  } catch {
    return refuse('storage_unavailable', 503);
  }

  // The take is recorded now that the links exist, and only if the handoff is still open to this person.
  const taken = await guarded(() =>
    orm.transaction(async (tx) => {
      await readableOpenHandoff(tx, requested, handoffId);
      await markDownloaded(tx, requested, handoffId, now);
    }),
  );
  if (!taken.ok) return taken;
  return {
    ok: true,
    value: { files, totalBytes: files.reduce((sum, file) => sum + file.size, 0) },
  };
}
