// Downloads one file of the source to a temporary file on this machine, for the phase that copies the files of an import.
//
// What it promises:
//  - The address must be `https:` on a host the run's `fileHosts` lists, exactly as the address parser reads it (so no
//    credentials, no port, no look-alike name). Anything else is refused before a request is made.
//  - The key is sent bare, once, to that host. It is never sent on a redirect, not even back to the first host.
//  - At most two redirects. Every request, redirects included, goes through `pinnedRequest`: one resolution, public
//    addresses only, port 443, the connection pinned to what was checked.
//  - No compression is asked for and none is accepted, so the bytes counted against `maxBytes` are the bytes stored.
//    The count is of bytes received, whatever any length header says. A source that goes quiet for the idle time is cut.
//  - The file is written with mode 0600 in a folder of its own (0700) and the folder is removed on every path: a
//    failure, the stop signal, the caller's `discardDownload`, and the end of the process.
//  - The stored type comes from the first bytes, never from a header or a name: a raster image keeps its type and may be
//    shown inline, everything else is `application/octet-stream` and downloads.
//  - A failure is a code. Nothing of the key, the address or the answer is in it.
import { createWriteStream, rmSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ATTACHMENT_TYPES, safeFileName } from '@torch/shared/mutations/attachment';
import { sniffMatches } from '../../files/sniff.ts';
import { PinnedRequestError, pinnedRequest } from '../../net/pinned-request.ts';
import type { ImportHttp } from '../phase.ts';

export type DownloadCode =
  | 'not_found'
  | 'forbidden'
  | 'too_large'
  | 'address'
  | 'redirect'
  | 'timeout'
  | 'network'
  /** The source is busy (429, or a 503 that names a wait): `retryAfterMs` is the wait it asked for, bounded. */
  | 'try_later'
  /** A failure on this machine (disk full, no permission): not the source's, and no other file will do better. */
  | 'local';

export type DownloadResult =
  | {
      ok: true;
      /** The file, mode 0600, alone in its folder. The caller removes it with `discardDownload`. */
      path: string;
      size: number;
      fileName: string;
      contentType: string;
      inline: boolean;
    }
  | { ok: false; code: DownloadCode; retryAfterMs?: number };

export type DownloadInput = {
  http: ImportHttp;
  /** The key of the source. Sent on the first request only. */
  key: string;
  url: string;
  maxBytes: number;
  /** When it aborts the download stops, its folder goes, and the call rejects with the reason of the signal. */
  signal?: AbortSignal;
  /** Time without a byte, from the end of the headers on. Default 30 s. */
  idleMs?: number;
  /** Time to get the headers of each request. Default 30 s. */
  headerMs?: number;
  /** The whole download, from the first request to the last byte, whatever the idle limit says. Default 1 hour. */
  totalMs?: number;
  /** Where the private folder is made. Default: the system's temporary folder. */
  tempRoot?: string;
};

const MAX_REDIRECTS = 2;
const IDLE_MS = 30_000;
const HEADER_MS = 30_000;
const TOTAL_MS = 3_600_000;
const DEFAULT_WAIT_MS = 30_000;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 300_000;
const SNIFF_BYTES = 512;
const FOLDER_PREFIX = 'import-files-';
const FILE_NAME = 'file';
/** What a failing disk or folder says (the write of the temporary file), as opposed to what a broken connection says. */
const LOCAL_CODES = new Set([
  'ENOSPC',
  'EDQUOT',
  'EACCES',
  'EPERM',
  'EROFS',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'ENAMETOOLONG',
  'EEXIST',
]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// ---- the folders in use, so the end of the process takes them with it

const active = new Set<string>();
let exitHookInstalled = false;

/** Removes every folder a download still holds. Runs when the process ends; exported for the test of exactly that. */
export function removeActiveDownloadsSync(): void {
  for (const dir of active) rmSync(dir, { recursive: true, force: true });
  active.clear();
}

function trackFolder(dir: string): void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', removeActiveDownloadsSync);
  }
  active.add(dir);
}

async function dropFolder(dir: string): Promise<void> {
  active.delete(dir);
  await rm(dir, { recursive: true, force: true });
}

/** Removes the file of a finished download and the folder it was alone in. Safe to call again. */
export async function discardDownload(path: string): Promise<void> {
  const dir = dirname(path);
  // Only a folder this module made: a path from anywhere else is not ours to remove.
  if (active.has(dir)) await dropFolder(dir);
}

/**
 * Removes the folders of earlier processes that were killed before they could clean up: only ours (by name) and only
 * older than `olderThanMs`, so a download that is running now is never touched.
 */
export async function sweepStaleDownloads(
  root: string = tmpdir(),
  olderThanMs = 86_400_000,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  const limit = Date.now() - olderThanMs;
  for (const name of names) {
    if (!name.startsWith(FOLDER_PREFIX)) continue;
    const dir = join(root, name);
    if (active.has(dir)) continue;
    try {
      if ((await stat(dir)).mtimeMs < limit) await rm(dir, { recursive: true, force: true });
    } catch {
      // gone already, or not ours to read: nothing to do
    }
  }
}

// ---- type and name

/** The raster image types a browser may show inline, from the shared allowlist. */
const RASTER_TYPES = Object.entries(ATTACHMENT_TYPES)
  .filter(([, type]) => type.inline && type.signature)
  .map(([name]) => name);

function storedType(head: Uint8Array): { contentType: string; inline: boolean } {
  for (const type of RASTER_TYPES) {
    if (sniffMatches(type, head)) return { contentType: type, inline: true };
  }
  return { contentType: 'application/octet-stream', inline: false };
}

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** The name a `Content-Disposition` header gives (the extended form first), or null. */
function dispositionName(header: string | undefined): string | null {
  if (!header) return null;
  const extended = /filename\*\s*=\s*(?:utf-8|UTF-8)'[^']*'([^;]+)/i.exec(header);
  if (extended?.[1]) {
    const name = decode(extended[1].trim());
    if (name) return name;
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  const raw = plain?.[1] ?? plain?.[2];
  return raw ? raw.replace(/\\(.)/g, '$1').trim() : null;
}

function nameOf(response: IncomingMessage, original: URL): string {
  const fromHeader = dispositionName(response.headers['content-disposition']);
  if (fromHeader) return safeFileName(fromHeader);
  const last = original.pathname.split('/').pop() ?? '';
  return safeFileName(decode(last) ?? last);
}

// ---- the download

class Limit extends Error {}
class Idle extends Error {}

const toError = (code: DownloadCode): DownloadResult => ({ ok: false, code });

/** The wait a `Retry-After` asks for (seconds or a date), kept between one second and five minutes; 30 s when it says nothing usable. */
function waitOf(header: string | undefined, now = Date.now()): number {
  let ms = DEFAULT_WAIT_MS;
  const value = header?.trim() ?? '';
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (value !== '') {
    const at = Date.parse(value);
    if (Number.isFinite(at)) ms = at - now;
  }
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
}

class TotalTimeout extends Error {}

export async function downloadFile(input: DownloadInput): Promise<DownloadResult> {
  const { http, key, maxBytes, signal } = input;
  const local = http.localTest;

  let original: URL;
  try {
    original = new URL(input.url);
  } catch {
    return toError('address');
  }
  // `host` carries the port when it is not the default one, so `:8443` is a different host. A name with a trailing
  // dot, a look-alike suffix or credentials in front are all different from what the list holds.
  if (
    original.protocol !== 'https:' ||
    original.username !== '' ||
    original.password !== '' ||
    !http.fileHosts.includes(original.host)
  ) {
    return toError('address');
  }
  signal?.throwIfAborted();

  let dir: string;
  try {
    dir = await mkdtemp(join(input.tempRoot ?? tmpdir(), FOLDER_PREFIX));
  } catch {
    return toError('local');
  }
  trackFolder(dir);
  let keep = false;
  // The whole download has a cap of its own, beside the idle limit: a source that sends a byte now and then cannot hold a run.
  const whole = new AbortController();
  const wholeTimer = setTimeout(() => whole.abort(new TotalTimeout()), input.totalMs ?? TOTAL_MS);
  const stop = signal ? AbortSignal.any([signal, whole.signal]) : whole.signal;
  try {
    let current = original;
    let response: IncomingMessage | undefined;
    for (let hop = 0; ; hop++) {
      const reachesStandIn = local?.hosts?.includes(current.hostname) === true;
      try {
        response = await pinnedRequest(current, {
          headers: {
            accept: '*/*',
            'accept-encoding': 'identity',
            'user-agent': 'import-fetch/1',
            // Only the first request carries the key; a redirect never does, not even back to the first host.
            ...(hop === 0 ? { authorization: key } : {}),
          },
          timeoutMs: input.headerMs ?? HEADER_MS,
          signal: stop,
          ...(local?.lookup ? { lookup: local.lookup } : {}),
          ...(local?.ca ? { ca: local.ca } : {}),
          ...(reachesStandIn
            ? { allowPrivate: true, ...(local?.port ? { port: local.port } : {}) }
            : {}),
        });
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (whole.signal.aborted) return toError('timeout');
        if (error instanceof PinnedRequestError) {
          if (error.code === 'timeout') return toError('timeout');
          if (error.code === 'network') return toError('network');
          return toError('address');
        }
        return toError('network');
      }

      const status = response.statusCode ?? 0;
      if (!REDIRECTS.has(status)) break;
      const location = response.headers.location;
      response.destroy();
      if (hop >= MAX_REDIRECTS || !location) return toError('redirect');
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return toError('redirect');
      }
      if (next.protocol !== 'https:') return toError('redirect');
      current = next;
    }

    const status = response.statusCode ?? 0;
    if (status !== 200) {
      response.destroy();
      if (status === 404 || status === 410) return toError('not_found');
      if (status === 401 || status === 403) return toError('forbidden');
      const asked = response.headers['retry-after'];
      if (status === 429 || (status === 503 && asked !== undefined)) {
        return { ok: false, code: 'try_later', retryAfterMs: waitOf(asked) };
      }
      return toError('network');
    }
    const encoding = String(response.headers['content-encoding'] ?? 'identity')
      .trim()
      .toLowerCase();
    if (encoding !== '' && encoding !== 'identity') {
      response.destroy();
      return toError('network');
    }
    const declared = Number(response.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      response.destroy();
      return toError('too_large');
    }

    const path = join(dir, FILE_NAME);
    const idleMs = input.idleMs ?? IDLE_MS;
    const body = response;
    let received = 0;
    const head: Buffer[] = [];
    let headLength = 0;
    let idle: NodeJS.Timeout | undefined;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => body.destroy(new Idle()), idleMs);
    };
    const target = createWriteStream(path, { mode: 0o600, flags: 'wx' });
    let localFailure = false;
    // The pipeline hands its own failures (a cut connection, the limit) to this stream too: only a disk error counts here.
    target.once('error', (error: NodeJS.ErrnoException) => {
      localFailure = LOCAL_CODES.has(error.code ?? '');
    });
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > maxBytes) return done(new Limit());
        if (headLength < SNIFF_BYTES) {
          head.push(chunk);
          headLength += chunk.length;
        }
        touch();
        done(null, chunk);
      },
    });
    touch();
    try {
      await pipeline(body, counter, target, { signal: stop });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (localFailure) return toError('local');
      if (whole.signal.aborted) return toError('timeout');
      if (error instanceof Limit) return toError('too_large');
      if (error instanceof Idle) return toError('timeout');
      return toError('network');
    } finally {
      clearTimeout(idle);
      body.destroy();
    }

    const { contentType, inline } = storedType(Buffer.concat(head).subarray(0, SNIFF_BYTES));
    keep = true;
    return {
      ok: true,
      path,
      size: received,
      fileName: nameOf(body, original),
      contentType,
      inline,
    };
  } finally {
    clearTimeout(wholeTimer);
    if (!keep) await dropFolder(dir);
  }
}

/**
 * A text the source holds as a file of its own (a text too long for its place): written to a folder of this module, so it
 * is removed like a download (`discardDownload`, the exit hook, the sweep) and put to storage the same way.
 */
export async function stageText(
  text: string,
  fileName: string,
  tempRoot: string = tmpdir(),
): Promise<DownloadResult> {
  let dir: string;
  try {
    dir = await mkdtemp(join(tempRoot, FOLDER_PREFIX));
  } catch {
    return toError('local');
  }
  trackFolder(dir);
  const path = join(dir, FILE_NAME);
  try {
    await writeFile(path, text, { mode: 0o600, flag: 'wx' });
  } catch {
    await dropFolder(dir);
    return toError('local');
  }
  return {
    ok: true,
    path,
    size: Buffer.byteLength(text),
    fileName: safeFileName(fileName),
    contentType: 'application/octet-stream',
    inline: false,
  };
}
