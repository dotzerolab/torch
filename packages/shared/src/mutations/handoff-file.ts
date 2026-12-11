// What a client may send to start a handoff file upload, and the rules for the path a file keeps inside its handoff
// (a folder is a set of files with relative paths). Shared so the web checks a path before it sends a byte and the
// server checks the same rules when it presigns. No Node imports: this file reaches the browser bundle.
import { z } from 'zod';
import { CONTROL, INVISIBLE } from './attachment.ts';

/** Files of one handoff (a folder of source files is the case this is sized for). */
export const MAX_FILES_PER_HANDOFF = 1000;
/** Default largest file of a handoff: 100 MiB. `HANDOFF_MAX_FILE_BYTES` may change it, never above the absolute max. */
export const HANDOFF_DEFAULT_MAX_FILE_BYTES = 104_857_600;
/** Default total size of the files of one handoff: 1 GiB. `HANDOFF_MAX_TOTAL_BYTES` may change it. */
export const HANDOFF_DEFAULT_MAX_TOTAL_BYTES = 1_073_741_824;
/** The most any limit can be set to, and the largest object one presigned POST can carry (5 GiB). */
export const HANDOFF_ABSOLUTE_MAX_BYTES = 5_368_709_120;

const MAX_SEGMENT = 200;
const MAX_PATH = 500;
const MAX_DEPTH = 20;

// The invisible and control ranges of `safeFileName` (non-global copies, so `test` keeps no state), plus the line and
// paragraph separators.
const FORBIDDEN = new RegExp(`${CONTROL.source}|${INVISIBLE.source}|[\\u2028\\u2029]`);

export type PathRefusal =
  | 'empty'
  | 'absolute'
  | 'drive'
  | 'backslash'
  | 'forbidden_character'
  | 'empty_segment'
  | 'dot_segment'
  | 'segment_too_long'
  | 'too_deep'
  | 'too_long';

/**
 * A relative path that is safe to keep and to build a download tree from: NFC, `/` as the only separator (a backslash
 * is a refusal, not a separator), no empty, `.` or `..` segment, no leading `/`, no drive prefix, no control,
 * bidirectional or zero-width character, each segment 1..200 characters, the whole path at most 500 and at most 20
 * deep. The path is only ever a label: nothing resolves it against a file system on the server.
 */
export function safeRelativePath(
  raw: string,
): { ok: true; path: string } | { ok: false; reason: PathRefusal } {
  const path = raw.normalize('NFC');
  const refuse = (reason: PathRefusal) => ({ ok: false as const, reason });
  if (path === '') return refuse('empty');
  if (path.startsWith('/')) return refuse('absolute');
  if (/^[A-Za-z]:/.test(path)) return refuse('drive');
  if (path.includes('\\')) return refuse('backslash');
  if (FORBIDDEN.test(path)) return refuse('forbidden_character');
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '') return refuse('empty_segment');
    if (segment === '.' || segment === '..') return refuse('dot_segment');
  }
  for (const segment of segments) {
    if (Array.from(segment).length > MAX_SEGMENT) return refuse('segment_too_long');
  }
  if (segments.length > MAX_DEPTH) return refuse('too_deep');
  if (Array.from(path).length > MAX_PATH) return refuse('too_long');
  return { ok: true, path };
}

/** Two files whose keys are equal collide: they differ only in case or in Unicode normalisation. */
export function foldPathKey(path: string): string {
  return path.normalize('NFC').toLowerCase().normalize('NFC');
}

/**
 * The start of a handoff file upload. The type hint is accepted and ignored: every handoff file is stored and served as
 * `application/octet-stream`, download only.
 */
export const handoffFileInitInput = z.strictObject({
  path: z.string().min(1).max(1000),
  size: z.number().int().min(1).max(HANDOFF_ABSOLUTE_MAX_BYTES),
  contentTypeHint: z.string().max(200).optional(),
});
export type HandoffFileInitInput = z.infer<typeof handoffFileInitInput>;
