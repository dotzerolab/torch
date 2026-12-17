// "Download all": the files of a handoff in one zip, built in the browser. The server answers a manifest (path, size and a
// signed link per file) and the files travel from the storage to the browser; nothing passes this server.
//
// What the zip may hold is decided HERE, not trusted from the manifest: every path is checked again with
// `safeRelativePath` (the server's own rule), and one that fails (`..`, absolute, drive prefix, backslash, control
// characters) is skipped, reported and never fetched or written. Two paths that differ only in case or in Unicode
// normalisation would overwrite each other on extraction: the later one gets a numeric suffix (`notes (2).txt`) that no
// other file uses. A file that cannot be fetched is reported and the others are still zipped.
//
// The signed links are secrets for ten minutes: this module never logs one, stores one, puts one in an error or returns
// one (a failure is named by its path alone). Where the browser can write a file as it goes (File System Access API) the
// zip streams to it; otherwise it is built as a Blob, up to 500 MB, and larger sets are offered as per-file links.
import { foldPathKey, safeRelativePath } from '@torch/shared/mutations/handoff-file';
import { downloadZip } from 'client-zip';

/** The largest zip built in memory when the browser cannot write a file as it goes. */
export const MAX_BLOB_BYTES = 500_000_000;

export type ManifestFile = { path: string; size: number; url: string };

export type DownloadDeps = {
  fetch: (url: string) => Promise<Response>;
  /** The file the person chose with the File System Access API, open for writing; null when the browser has none. */
  sink: WritableStream<Uint8Array> | null;
  /** Hands a Blob to the browser as a download (the fallback). */
  saveBlob: (name: string, blob: Blob) => void;
  /** The name of the zip file. */
  name: string;
};

export type DownloadResult =
  | { ok: true }
  /** `failed` are paths; `tooLarge` says nothing was fetched because the set is too big to zip in memory. */
  | { ok: false; failed: string[]; tooLarge?: true };

type Planned = { name: string; original: string; url: string; size: number };

/** `dir/notes.txt` and 2 give `dir/notes (2).txt`; a leading dot is not an extension. */
function numbered(path: string, n: number): string {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  const leaf = path.slice(slash + 1);
  const dot = leaf.lastIndexOf('.');
  const split = dot > 0 ? dot : leaf.length;
  return `${dir}${leaf.slice(0, split)} (${n})${leaf.slice(split)}`;
}

/** The files that may be zipped, each with the name it gets, and the paths that may not. */
function plan(files: ManifestFile[]): { planned: Planned[]; skipped: string[] } {
  const skipped: string[] = [];
  const valid: { path: string; file: ManifestFile }[] = [];
  for (const file of files) {
    const checked = safeRelativePath(file.path);
    if (checked.ok) valid.push({ path: checked.path, file });
    else skipped.push(file.path);
  }
  // Every name that is already taken by a file keeps its owner: renamed files never land on one.
  const taken = new Set(valid.map((one) => foldPathKey(one.path)));
  const used = new Set<string>();
  const planned: Planned[] = [];
  for (const { path, file } of valid) {
    let name = path;
    if (used.has(foldPathKey(name))) {
      let n = 2;
      do {
        name = numbered(path, n);
        n += 1;
      } while (taken.has(foldPathKey(name)) || used.has(foldPathKey(name)));
      // A suffix can push a path over a limit: that file is skipped like any other bad path.
      if (!safeRelativePath(name).ok) {
        skipped.push(file.path);
        continue;
      }
    }
    used.add(foldPathKey(name));
    planned.push({ name, original: file.path, url: file.url, size: file.size });
  }
  return { planned, skipped };
}

/** The safe paths of a manifest with their links, for the screen that offers them one by one. Kept in memory only. */
export function perFileLinks(manifest: { files: ManifestFile[] }): { path: string; url: string }[] {
  return manifest.files.flatMap((file) => {
    const checked = safeRelativePath(file.path);
    return checked.ok ? [{ path: checked.path, url: file.url }] : [];
  });
}

export async function downloadAll(
  manifest: { files: ManifestFile[] },
  deps: DownloadDeps,
): Promise<DownloadResult> {
  const { planned, skipped } = plan(manifest.files);
  const failed = [...skipped];
  const total = planned.reduce((sum, one) => sum + one.size, 0);
  if (deps.sink === null && total > MAX_BLOB_BYTES) return { ok: false, failed, tooLarge: true };
  if (planned.length === 0) return { ok: false, failed };

  const streaming = deps.sink !== null;
  let added = 0;
  let current = '';
  async function* entries() {
    for (const one of planned) {
      current = one.original;
      let input: Response | Blob;
      try {
        const response = await deps.fetch(one.url);
        if (!response.ok) throw new Error('refused');
        // A stream goes on to the file as it arrives; a Blob is read whole first, so a cut shows before it is zipped.
        input = streaming ? response : await response.blob();
      } catch {
        failed.push(one.original);
        continue;
      }
      added += 1;
      yield { name: one.name, input };
    }
  }

  try {
    const zip = downloadZip(entries());
    if (deps.sink) await zip.body?.pipeTo(deps.sink);
    else {
      const blob = await zip.blob();
      if (added > 0) deps.saveBlob(deps.name, blob);
    }
  } catch {
    // A file cut off while it was streaming: the one being written is named, never the error (it may hold a link).
    if (!failed.includes(current) && current !== '') failed.push(current);
    return { ok: false, failed };
  }
  return failed.length === 0 && added > 0 ? { ok: true } : { ok: false, failed };
}
