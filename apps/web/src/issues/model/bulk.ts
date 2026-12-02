// A change to many issues at once: one write per issue, queued in order (each is its own PATCH, so each can be refused on
// its own), and a count of what the server accepted. The screen decides which issues take part and what the patch is.
import { ApiError } from '../../api.ts';

/** The most issues one action changes: more would queue a long run of writes behind a single click. */
export const MAX_BULK = 200;

export type BulkResult = {
  ok: number;
  /** The issues the server refused (or that could not be sent), in the order they were given, with the code of each. */
  failed: { id: string; code: string }[];
};

const codeOf = (failure: unknown): string => (failure instanceof ApiError ? failure.code : 'error');

/**
 * Runs `send` for every id with the same `patch`. Every send is started in the order of `ids` before any is waited for, so
 * the outbox holds the writes in that order; the result is known when all of them are settled.
 */
export async function applyBulk<P>(
  ids: readonly string[],
  patch: P,
  send: (id: string, patch: P) => Promise<void>,
): Promise<BulkResult> {
  if (ids.length > MAX_BULK) {
    throw new ApiError(400, 'too_many', `Change at most ${MAX_BULK} issues at once.`);
  }
  const jobs = ids.map((id) => {
    try {
      return send(id, patch);
    } catch (failure) {
      return Promise.reject(failure);
    }
  });
  const settled = await Promise.allSettled(jobs);
  const failed: BulkResult['failed'] = [];
  settled.forEach((outcome, index) => {
    if (outcome.status === 'rejected') {
      failed.push({ id: ids[index] as string, code: codeOf(outcome.reason) });
    }
  });
  return { ok: ids.length - failed.length, failed };
}
