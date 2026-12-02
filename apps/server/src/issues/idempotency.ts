// `Idempotency-Key` for the writes of the issue API (spec section 6): the same person, key and request get the stored
// answer again and write nothing; the same key with another request is 422. The record is written in the transaction of
// the change, so a change that is refused or rolled back never keeps its key, and two requests with one key at the same
// time make one change (the second waits for the first, then replays it). Create, update, archive, relations, links and
// subscribers all go through here.
import { createHash } from 'node:crypto';
import { idempotencyKey } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { IssueRefusal, refusal } from './errors.ts';
import type { Failure } from './update-issue.ts';

/** What a change answers and the status it answered with: both are stored and given back on a replay. */
export type StoredResult<T> = { status: number; body: T };

/** Sorted keys at every depth, so two bodies with the same content hash the same whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The hash of a request: what it does (`operation`, with the ids in the path) and its body. */
export const hashRequest = (input: unknown): string =>
  createHash('sha256').update(canonicalJson(input)).digest('hex');

/**
 * Runs `run` once per key. Without a key it just runs. With one, the key row is inserted first: a second request with the
 * same key waits on it until the first commits (then it replays the stored answer) or rolls back (then it runs). A key
 * seen before with another `hashOf` is 422 `idempotency_key_reused`. The answer of `run` is stored in the same transaction.
 *
 * Refusals are thrown (`IssueRefusal`), never returned, so the transaction rolls back and the key row goes with it.
 */
export async function withIdempotency<T>(
  tx: Tx,
  actor: Pick<ClientActor, 'workspaceId' | 'memberId'>,
  key: string | undefined,
  hashOf: string,
  run: () => Promise<StoredResult<T>>,
): Promise<StoredResult<T> & { replayed: boolean }> {
  if (key === undefined) return { ...(await run()), replayed: false };

  const inserted = await tx
    .insert(idempotencyKey)
    .values({
      workspaceId: actor.workspaceId,
      actorId: actor.memberId,
      key,
      requestHash: hashOf,
      status: 0,
      response: {},
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKey.key });

  if (inserted.length === 0) {
    const [stored] = await tx
      .select()
      .from(idempotencyKey)
      .where(
        and(
          eq(idempotencyKey.workspaceId, actor.workspaceId),
          eq(idempotencyKey.actorId, actor.memberId),
          eq(idempotencyKey.key, key),
        ),
      );
    if (!stored) throw refusal('not_found', 404);
    if (stored.requestHash !== hashOf) throw refusal('idempotency_key_reused', 422);
    return { status: stored.status, body: stored.response as T, replayed: true };
  }

  const result = await run();
  await tx
    .update(idempotencyKey)
    .set({ status: result.status, response: result.body as never })
    .where(
      and(
        eq(idempotencyKey.workspaceId, actor.workspaceId),
        eq(idempotencyKey.actorId, actor.memberId),
        eq(idempotencyKey.key, key),
      ),
    );
  return { ...result, replayed: false };
}

/** The options every idempotent write takes: the `Idempotency-Key` header, when the caller sent one. */
export type IdempotencyOptions = { idempotencyKey?: string };

/** What a stored change answers: its transaction id, and the value it returned (relations, links, subscribers). */
type StoredChange = { txid: number; value?: unknown };

/**
 * A change in its own transaction, idempotent under `opts.idempotencyKey`. `work` does the change and answers `{ ok: true,
 * txid, ... }` or a `Failure`; with a key, a failure rolls everything back (the key too) and is returned as it is. On a replay `work`
 * does not run: `guard` (the same checks a fresh request makes, minus the ones about the issue's state) runs instead, so
 * a person who lost access gets the refusal, never the stored answer; then the first answer comes back with `replayed`.
 */
export async function idempotentChange<R extends { ok: true; txid: number; value?: unknown }>(
  orm: Orm,
  requested: ClientActor,
  opts: IdempotencyOptions,
  hashOf: string,
  guard: (tx: Tx) => Promise<Failure | null>,
  work: (tx: Tx) => Promise<R | Failure>,
): Promise<(R & { replayed?: true }) | Failure> {
  // Without a key the change is exactly what it was before keys: its transaction commits whatever `work` answers, a
  // refusal included (the attachment code relies on that to keep what it wrote before refusing a file).
  if (opts.idempotencyKey === undefined) return orm.transaction(work);
  try {
    return await orm.transaction(async (tx) => {
      let fresh: R | undefined;
      const stored = await withIdempotency<StoredChange>(
        tx,
        requested,
        opts.idempotencyKey,
        hashOf,
        async () => {
          const outcome = await work(tx);
          if (!outcome.ok) throw new IssueRefusal(outcome);
          fresh = outcome;
          const body: StoredChange =
            outcome.value === undefined
              ? { txid: outcome.txid }
              : { txid: outcome.txid, value: outcome.value };
          return { status: 200, body };
        },
      );
      if (!stored.replayed) {
        if (!fresh) throw new Error('an idempotent change finished without an answer');
        return fresh;
      }
      const refusedNow = await guard(tx);
      if (refusedNow) throw new IssueRefusal(refusedNow);
      const answer: { ok: true; txid: number; value?: unknown; replayed: true } = {
        ok: true,
        txid: stored.body.txid,
        replayed: true,
      };
      if (stored.body.value !== undefined) answer.value = stored.body.value;
      return answer as R & { replayed: true };
    });
  } catch (error) {
    if (error instanceof IssueRefusal) return { ok: false, ...error.error };
    throw error;
  }
}
