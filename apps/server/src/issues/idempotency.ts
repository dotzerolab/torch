// `Idempotency-Key` for the writes of the issue API (spec section 6): the key, the hash and the replay itself live in
// `mutations/idempotency.ts`; what is left here is what only the issue writes need, a change in its own transaction that
// stays idempotent under the header. Update, archive, relations, links and subscribers all go through `idempotentChange`.
import type { Orm, Tx } from '../db.ts';
import { withIdempotency } from '../mutations/idempotency.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { IssueRefusal } from './errors.ts';
import type { Failure } from './update-issue.ts';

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
