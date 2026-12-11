// The answers of the handoff services: a value, or the same `{ ok: false, code, status, message?, details? }` refusal as
// the issue API, so one `errorResponse` serves both. A refusal inside a transaction is thrown, which rolls the whole call
// back (an idempotency claim included); the service turns it into a returned failure at its edge.
import { type IssueApiError, IssueRefusal, refusal } from '../issues/errors.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';

export type { Failure };
export { IssueRefusal, refusal, refuse };

/** `replayed` is set when the answer is the stored one of an earlier send with the same `Idempotency-Key`. */
export type HandoffResult<T> = { ok: true; value: T; replayed?: true } | Failure;

export const failureOf = (error: IssueApiError): Failure => ({ ok: false, ...error });

/** The first problem of a zod parse, as a 400 `invalid_input` that names the field. */
export function invalidInput(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): Failure {
  const first = error.issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return refuse('invalid_input', 400, { message: `${where}${first?.message ?? ''}` });
}

/** What every refusal about a person a sender may not reach says: the same text for "missing" and "not visible". */
export const invalidRecipient = () => refusal('invalid_recipient', 422);
