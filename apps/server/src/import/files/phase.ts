// The phase that copies the files of an import: every `embedded_file` row of the workspace that is `pending` or `failed`
// is downloaded from the source (or, for a text kept as a file, written from the text), put in storage under a key of its
// own, and only then marked `ready`. A text is written before its files exist, so this runs after publishing and the
// report says "do not close the source yet" while any file is missing.
//
// What it promises:
//  - Four files at a time. The same address in two rows is downloaded once and stored once per row (the storage key is
//    unique per row, so removing one text's file never breaks another's).
//  - Order for one row: download, `put`, then the row. A stop between the last two leaves a pending row and an object
//    under the key that row will use again: the next call ends `ready`, with one object.
//  - A file that fails is `failed` with its code and a note; the run goes on. A file that fails again with the same code
//    writes nothing to its row. A temporary failure (busy, 5xx, network, timeout) is tried up to three times with growing
//    waits; "busy" pauses every lane for the wait the source asked for. Every wait ends at once on cancel.
//  - Ten refusals in a row with no success mean the key no longer works; a disk error on this machine, or a storage that
//    fails three times, means no file will work; the run's byte cap means no more room. Each ends the phase with ONE
//    note, and the rows not tried yet stay as they are.
import { embeddedFile } from '@torch/shared/db/schema';
import type { ImportNote } from '@torch/shared/import-access';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { importedFileKeyOf } from '../../files/keys.ts';
import { readSecretsConfig } from '../../secrets/config.ts';
import type { Phase, PhaseContext } from '../phase.ts';
import {
  type DownloadCode,
  type DownloadInput,
  type DownloadResult,
  discardDownload,
  downloadFile,
  stageText,
  sweepStaleDownloads,
} from './download.ts';

type Row = typeof embeddedFile.$inferSelect;

export type FilesPhaseOptions = {
  /**
   * The text of a row whose source is `text:<hash>` (a text too long for its place, kept as a file): null when it cannot be
   * found. Supplied by whoever maps the staged items; the phase only needs the words.
   */
  textOf: (row: Row, ctx: PhaseContext) => Promise<string | null>;
  /** Largest file and most bytes in all, per run. Default: the defaults of `IMPORT_MAX_FILE_BYTES` and `IMPORT_MAX_TOTAL_BYTES`. */
  limits?: { maxFileBytes: number; maxTotalBytes: number };
  /** Where the folders of the downloads are made. Default: the system's temporary folder. */
  tempRoot?: string;
  /** Files at a time. Default 4. */
  lanes?: number;
  /** Pauses before the second and the third try of a temporary failure. Default 2 s and 8 s. */
  waitsMs?: readonly number[];
  /** Waits `ms`; rejects with the reason of `signal` when it aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The time limits of one download (tests make them short). */
  download?: Pick<DownloadInput, 'idleMs' | 'headerMs' | 'totalMs'>;
};

const LANES = 4;
const TRIES = 3;
const WAITS_MS = [2_000, 8_000];
const FORBIDDEN_IN_A_ROW = 10;
const PROGRESS_EVERY_MS = 2_000;

const TEMPORARY = new Set<DownloadCode | 'storage'>(['try_later', 'network', 'timeout']);

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

type StopReason = 'forbidden' | 'local' | 'storage' | 'total';

export function createFilesPhase(options: FilesPhaseOptions): Phase {
  const limits = options.limits ?? {
    maxFileBytes: readSecretsConfig({}).maxFileBytes,
    maxTotalBytes: readSecretsConfig({}).maxTotalBytes,
  };
  const lanes = options.lanes ?? LANES;
  const waits = options.waitsMs ?? WAITS_MS;
  const sleep = options.sleep ?? defaultSleep;

  return async function filesPhase(ctx) {
    const { orm, run, signal } = ctx;
    const workspaceId = run.workspaceId;
    const notes: ImportNote[] = [];
    const note = (
      code: ImportNote['code'],
      severity: ImportNote['severity'],
      row: Row | null,
      data: ImportNote['data'],
    ) =>
      notes.push({
        code,
        severity,
        kind: row ? row.ownerType : null,
        teamExternalId: null,
        identifier: null,
        // Never the address of a file: at the source it opens for every member of its workspace, whatever the team, and a
        // note without a team is shown to every admin. The report names the object by our ids; the object does its own check.
        url: null,
        data: {
          ...(row ? { ownerType: row.ownerType, ownerId: row.ownerId, fileId: row.id } : {}),
          ...data,
        },
      });
    const flushNotes = async () => {
      if (notes.length === 0) return;
      await ctx.note(notes.splice(0));
    };

    if (!ctx.storage) {
      note('storage_off', 'blocker', null, {});
      await flushNotes();
      return;
    }
    const storage = ctx.storage;

    await sweepStaleDownloads(options.tempRoot);

    const rows = await orm
      .select()
      .from(embeddedFile)
      .where(
        and(
          eq(embeddedFile.workspaceId, workspaceId),
          inArray(embeddedFile.status, ['pending', 'failed']),
        ),
      )
      .orderBy(embeddedFile.id);

    // One group per address, in the order of the first row of each.
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const group = groups.get(row.sourceKey);
      if (group) group.push(row);
      else groups.set(row.sourceKey, [row]);
    }
    const queue = [...groups.values()];

    const priorBytes = Number(
      ((run.progress as { files?: { bytes?: number } }).files?.bytes as number | undefined) ?? 0,
    );
    let bytes = Number.isFinite(priorBytes) ? priorBytes : 0;
    let next = 0;
    let stop: StopReason | null = null;
    let failure: unknown = null;
    let forbiddenInARow = 0;
    let forbiddenNotes: ImportNote[] = [];
    let paused: Promise<void> | null = null;
    let lastProgress = 0;

    const countFiles = async () => {
      const found = await orm
        .select({
          status: embeddedFile.status,
          n: sql<number>`count(*)::int`,
        })
        .from(embeddedFile)
        .where(eq(embeddedFile.workspaceId, workspaceId))
        .groupBy(embeddedFile.status);
      const of = (status: string) => found.find((f) => f.status === status)?.n ?? 0;
      return { ready: of('ready'), pending: of('pending'), failed: of('failed'), bytes };
    };
    const saveProgress = async (force = false) => {
      if (!force && Date.now() - lastProgress < PROGRESS_EVERY_MS) return;
      lastProgress = Date.now();
      await ctx.save(
        { ...(run.position as Record<string, unknown>) },
        { files: await countFiles() },
      );
    };

    const endWith = (reason: StopReason) => {
      stop ??= reason;
    };

    /** Waits while a lane has paused the others. */
    const waitForPause = async () => {
      while (paused) await paused;
    };
    const pauseAll = (ms: number) => {
      if (paused) return;
      const mine = sleep(ms, signal).finally(() => {
        if (paused === mine) paused = null;
      });
      paused = mine;
      mine.catch(() => {});
    };

    async function fetchOnce(group: Row[]): Promise<DownloadResult> {
      const first = group[0] as Row;
      if (first.sourceKey.startsWith('text:')) {
        const text = await options.textOf(first, ctx);
        if (text === null) return { ok: false, code: 'not_found' };
        if (Buffer.byteLength(text) > limits.maxFileBytes) return { ok: false, code: 'too_large' };
        return stageText(text, first.fileName ?? 'text.md', options.tempRoot);
      }
      const remaining = limits.maxTotalBytes - bytes;
      return downloadFile({
        http: ctx.http,
        key: await ctx.key(),
        url: first.sourceKey,
        maxBytes: Math.min(limits.maxFileBytes, remaining),
        signal,
        ...(options.tempRoot ? { tempRoot: options.tempRoot } : {}),
        ...options.download,
      });
    }

    async function markFailed(group: Row[], code: string) {
      for (const row of group) {
        // The same code again writes nothing: it would break "a second run changes nothing".
        if (row.status === 'failed' && row.errorCode === code) continue;
        await orm
          .update(embeddedFile)
          .set({ status: 'failed', errorCode: code })
          .where(and(eq(embeddedFile.workspaceId, workspaceId), eq(embeddedFile.id, row.id)));
      }
    }

    async function putWithRetries(input: Parameters<typeof storage.put>[0]): Promise<boolean> {
      for (let attempt = 0; attempt < TRIES; attempt++) {
        signal.throwIfAborted();
        try {
          await storage.put(input);
          return true;
        } catch {
          if (attempt < TRIES - 1)
            await sleep(waits[Math.min(attempt, waits.length - 1)] ?? 0, signal);
        }
      }
      return false;
    }

    async function processGroup(group: Row[]) {
      if (bytes >= limits.maxTotalBytes) return endWith('total');
      let result: DownloadResult = { ok: false, code: 'network' };
      for (let attempt = 0; attempt < TRIES; attempt++) {
        await waitForPause();
        signal.throwIfAborted();
        if (stop) return;
        result = await fetchOnce(group);
        if (result.ok || !TEMPORARY.has(result.code)) break;
        if (attempt === TRIES - 1) break;
        if (result.code === 'try_later') pauseAll(result.retryAfterMs ?? 30_000);
        else await sleep(waits[Math.min(attempt, waits.length - 1)] ?? 0, signal);
      }

      if (!result.ok) {
        if (result.code === 'local') return endWith('local');
        if (result.code === 'too_large' && limits.maxTotalBytes - bytes < limits.maxFileBytes) {
          return endWith('total'); // not that the file is too large: there is no room left in the run
        }
        await markFailed(group, result.code);
        const tooLarge = result.code === 'too_large';
        // One line per text that holds the file: each of them is missing it.
        const made = group.map(
          (row): ImportNote => ({
            code: tooLarge ? 'file_too_large' : 'file_failed',
            severity: 'warning',
            kind: row.ownerType,
            teamExternalId: null,
            identifier: null,
            url: null,
            data: {
              ownerType: row.ownerType,
              ownerId: row.ownerId,
              fileId: row.id,
              code: result.code as string,
            },
          }),
        );
        if (result.code === 'forbidden') {
          forbiddenInARow += group.length;
          forbiddenNotes.push(...made);
          if (forbiddenInARow >= FORBIDDEN_IN_A_ROW) endWith('forbidden');
        } else {
          notes.push(...made);
        }
        return;
      }

      // A file that arrived: whatever refusals came before were about those files, not about the key.
      forbiddenInARow = 0;
      notes.push(...forbiddenNotes);
      forbiddenNotes = [];
      try {
        for (const row of group) {
          signal.throwIfAborted();
          const key = importedFileKeyOf(workspaceId, row.id);
          const stored = await putWithRetries({
            key,
            path: result.path,
            size: result.size,
            contentType: result.contentType,
          });
          if (!stored) return endWith('storage');
          const [done] = await orm
            .update(embeddedFile)
            .set({
              status: 'ready',
              errorCode: null,
              fileName: row.fileName ?? result.fileName,
              contentType: result.contentType,
              sizeBytes: result.size,
              storageKey: key,
              readyAt: ctx.now(),
            })
            .where(and(eq(embeddedFile.workspaceId, workspaceId), eq(embeddedFile.id, row.id)))
            .returning({ id: embeddedFile.id });
          // The row went away while the file was on its way (its text was changed): nothing refers to the object.
          if (!done) await storage.remove(key);
          else bytes += result.size;
        }
      } finally {
        await discardDownload(result.path);
      }
    }

    async function lane() {
      while (!stop && !failure) {
        signal.throwIfAborted();
        const group = queue[next++];
        if (!group) return;
        try {
          await processGroup(group);
        } catch (error) {
          failure ??= error;
          return;
        }
        await saveProgress();
      }
    }

    await Promise.all(Array.from({ length: Math.min(lanes, queue.length) }, lane));

    if (!failure) {
      const reason = stop as StopReason | null;
      if (reason) {
        const left = queue.length - Math.min(next, queue.length);
        if (reason === 'total') {
          note('file_too_large', 'warning', null, { scope: 'run', stopped: true, remaining: left });
        } else if (reason === 'forbidden') {
          note('file_failed', 'warning', null, {
            code: 'forbidden',
            stopped: true,
            remaining: left,
          });
          forbiddenNotes = [];
        } else {
          note('file_failed', 'warning', null, { code: reason, stopped: true, remaining: left });
        }
      }
      notes.push(...forbiddenNotes);
    }
    // What was learned before a stop or a failure is kept; the failure then goes on to whoever called.
    await flushNotes();
    await saveProgress(true);
    if (failure) throw failure;
    signal.throwIfAborted();
  };
}
