// `Idempotency-Key` for every write that takes one (issues, comments, documents): the same person, key and request get
// the stored answer again and write nothing; the same key with another request is 422. The key row is written first, in
// the caller's transaction: a second request with the same key waits for the first to commit or roll back, then replays
// its stored answer, or runs if the first rolled back. A refusal must therefore be THROWN (it rolls the claim back); a
// returned failure would commit a claim with no answer.
import { createHash } from 'node:crypto';
import { idempotencyKey } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Tx } from '../db.ts';
import { refusal } from '../issues/errors.ts';
import type { ClientActor } from '../permissions/load-actor.ts';

/** Who a key belongs to: one person of one workspace. */
type KeyOwner = Pick<ClientActor, 'workspaceId' | 'memberId'>;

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

/**
 * The hash a request is compared by: the operation and everything that identifies what it asks for. A key stored on a
 * device before a release is replayed after it, so this text and the order of the keys it hashes must never change.
 */
export const requestHashOf = (request: unknown): string =>
  createHash('sha256').update(canonicalJson(request)).digest('hex');

export type Claim = { replay: { status: number; response: unknown } } | { claimed: true };

/**
 * Takes the key for this actor, or returns the stored answer of an earlier request with the same hash. The same key
 * with another hash throws 422 `idempotency_key_reused`.
 */
export async function claimIdempotency(
  tx: Tx,
  actor: KeyOwner,
  key: string,
  requestHash: string,
): Promise<Claim> {
  const inserted = await tx
    .insert(idempotencyKey)
    .values({
      workspaceId: actor.workspaceId,
      actorId: actor.memberId,
      key,
      requestHash,
      status: 0,
      response: {},
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKey.key });
  if (inserted.length > 0) return { claimed: true };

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
  if (stored.requestHash !== requestHash) throw refusal('idempotency_key_reused', 422);
  return { replay: { status: stored.status, response: stored.response } };
}

/** Finishes a claim made in this transaction: what a replay answers. Keep ids and the transaction id, never text. */
export async function storeIdempotent(
  tx: Tx,
  actor: KeyOwner,
  key: string,
  status: number,
  response: unknown,
): Promise<void> {
  await tx
    .update(idempotencyKey)
    .set({ status, response: response ?? {} })
    .where(
      and(
        eq(idempotencyKey.workspaceId, actor.workspaceId),
        eq(idempotencyKey.actorId, actor.memberId),
        eq(idempotencyKey.key, key),
      ),
    );
}

/** What a change answers and the status it answered with: both are stored and given back on a replay. */
export type StoredResult<T> = { status: number; body: T };

/**
 * Runs `run` once per key. Without a key it just runs. With one, the key is claimed first (a key seen before with another
 * `hashOf` is 422 `idempotency_key_reused`) and the answer of `run` is stored in the same transaction; a replay answers
 * what the first request stored, with `replayed: true`, and `run` does not run.
 */
export async function withIdempotency<T>(
  tx: Tx,
  actor: KeyOwner,
  key: string | undefined,
  hashOf: string,
  run: () => Promise<StoredResult<T>>,
): Promise<StoredResult<T> & { replayed: boolean }> {
  if (key === undefined) return { ...(await run()), replayed: false };
  const claim = await claimIdempotency(tx, actor, key, hashOf);
  if ('replay' in claim) {
    return { status: claim.replay.status, body: claim.replay.response as T, replayed: true };
  }
  const result = await run();
  await storeIdempotent(tx, actor, key, result.status, result.body);
  return { ...result, replayed: false };
}
