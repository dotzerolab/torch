// What goes into a handoff's file list and how one file travels: the path of every file is checked here, before any
// request, with the same rules the server applies (`safeRelativePath`); a refused file is listed and never sent. A file
// goes from the browser straight to the storage with a request the server signed (`init`), and the server then checks
// what arrived (`complete`). The path is only a label: nothing here resolves it against a file system.
import {
  foldPathKey,
  HANDOFF_ABSOLUTE_MAX_BYTES,
  MAX_FILES_PER_HANDOFF,
  type PathRefusal,
  safeRelativePath,
} from '@torch/shared/mutations/handoff-file';
import { apiFetch } from '../api.ts';
import type { UploadRequest } from '../attachments/types.ts';
import { sendFile, type UploadDeps } from '../attachments/uploadAttachment.ts';
import type { HandoffFile } from '../inbox/types.ts';

export type Candidate = { path: string; file: File };

export type RefusalReason = PathRefusal | 'duplicate' | 'empty' | 'too_large' | 'too_many';
export type Refusal = { path: string; reason: RefusalReason; limit?: number };

/** Files from a file input: a folder chosen with "Add folder" carries `webkitRelativePath`, a plain file its name. */
export function candidatesFromFiles(files: Iterable<File>): Candidate[] {
  return [...files].map((file) => ({
    path: file.webkitRelativePath ? file.webkitRelativePath : file.name,
    file,
  }));
}

type Entry = {
  isFile: boolean;
  isDirectory: boolean;
  fullPath: string;
  file?: (done: (file: File) => void, fail: (error: unknown) => void) => void;
  createReader?: () => {
    readEntries: (done: (entries: Entry[]) => void, fail: (error: unknown) => void) => void;
  };
};

const readAllEntries = async (directory: Entry): Promise<Entry[]> => {
  const reader = directory.createReader?.();
  if (!reader) return [];
  const all: Entry[] = [];
  // A reader hands out entries in batches until it answers with an empty one.
  for (;;) {
    const batch = await new Promise<Entry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (batch.length === 0) return all;
    all.push(...batch);
  }
};

async function walk(entry: Entry, found: Candidate[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => entry.file?.(resolve, reject));
    found.push({ path: entry.fullPath.replace(/^\/+/, ''), file });
  } else if (entry.isDirectory) {
    for (const child of await readAllEntries(entry)) await walk(child, found);
  }
}

/**
 * The files of a drop, folders included, with the path each has inside the folder that was dropped. The entries must
 * be taken while the drop event is still running, so that happens before the first `await`.
 */
export async function candidatesFromDrop(
  items: ArrayLike<DataTransferItem> | Iterable<DataTransferItem>,
): Promise<Candidate[]> {
  const entries: Entry[] = [];
  const plain: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== 'file') continue;
    const entry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => Entry | null }
    ).webkitGetAsEntry?.();
    if (entry) entries.push(entry);
    else {
      const file = item.getAsFile?.();
      if (file) plain.push(file);
    }
  }
  const found: Candidate[] = candidatesFromFiles(plain);
  for (const entry of entries) await walk(entry, found);
  return found;
}

/**
 * Which of the candidates may go. A path the server would refuse, an empty file (the storage keeps no empty object), one
 * over a size limit, one whose folded path is already listed or came earlier in the batch, and anything past the
 * file count a handoff carries are refused and reported, in the order they came. `maxFileBytes` is a limit the server
 * has already named; without one only the largest size the server can ever accept applies, because the operator may
 * have set a higher limit than the default and the server's own answer is the one that counts.
 */
export function planUploads(
  candidates: Candidate[],
  taken: string[],
  limits: { maxFileBytes?: number } = {},
): { accepted: Candidate[]; refused: Refusal[] } {
  const seen = new Set(taken.map(foldPathKey));
  const limit = Math.min(
    limits.maxFileBytes ?? HANDOFF_ABSOLUTE_MAX_BYTES,
    HANDOFF_ABSOLUTE_MAX_BYTES,
  );
  const accepted: Candidate[] = [];
  const refused: Refusal[] = [];
  for (const candidate of candidates) {
    const checked = safeRelativePath(candidate.path);
    if (!checked.ok) {
      refused.push({ path: candidate.path, reason: checked.reason });
    } else if (candidate.file.size === 0) {
      refused.push({ path: candidate.path, reason: 'empty' });
    } else if (candidate.file.size > limit) {
      refused.push({ path: candidate.path, reason: 'too_large', limit });
    } else if (seen.has(foldPathKey(checked.path))) {
      refused.push({ path: candidate.path, reason: 'duplicate' });
    } else if (taken.length + accepted.length >= MAX_FILES_PER_HANDOFF) {
      refused.push({ path: candidate.path, reason: 'too_many' });
    } else {
      seen.add(foldPathKey(checked.path));
      accepted.push({ path: checked.path, file: candidate.file });
    }
  }
  return { accepted, refused };
}

const defaultDeps: UploadDeps = { api: apiFetch, createRequest: () => new XMLHttpRequest() };

/**
 * Stages one file: asks the server for a signed request, sends the file to the storage with it (the signed fields first,
 * the file last) and has the server check it. Resolves with the id of the staged file, to attach it when the handoff is
 * sent. Rejects with an `ApiError` (`file_too_large` carries `details.maxBytes`) or an `AbortError`; a file whose upload
 * was cut leaves a pending row that the server's cleanup removes.
 */
export async function uploadHandoffFile(
  workspaceId: string,
  candidate: Candidate,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
  deps: UploadDeps = defaultDeps,
): Promise<{ id: string }> {
  const started = await deps.api<{ file: HandoffFile; upload: UploadRequest }>(
    `/api/w/${workspaceId}/handoff-files`,
    {
      method: 'POST',
      body: JSON.stringify({ path: candidate.path, size: candidate.file.size }),
      signal,
    },
  );
  await sendFile(deps.createRequest(), candidate.file, started.upload, onProgress, signal);
  const done = await deps.api<{ file: HandoffFile }>(
    `/api/w/${workspaceId}/handoff-files/${started.file.id}/complete`,
    { method: 'POST', signal },
  );
  return { id: done.file.id };
}
