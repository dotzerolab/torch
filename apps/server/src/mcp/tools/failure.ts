// A service's refusal as a tool answer: the code of the service, one to one, and its own text (or the standard one). The
// services answer in three shapes (`Failure`, the `error` of a create, `ServiceResult`); all three end here. A refusal
// never carries the details of the service: the message names the field when there is one, nothing else.
import { type IssueErrorCode, messageOf } from '../../issues/errors.ts';
import type { ToolOutcome } from '../context.ts';

type Refusal = { code: string; message?: string | undefined };
type Failed = Extract<ToolOutcome, { ok: false }>;

export function failed(refusal: Refusal): Failed {
  const text = refusal.message ?? messageOf(refusal.code as IssueErrorCode);
  return { ok: false, error: refusal.code, message: text ?? 'The request was refused.' };
}

/** The answer for an id, a reference or a name that does not resolve: the field is named, nothing else is said. */
export const invalidField = (field: string): Failed => ({
  ok: false,
  error: 'invalid_input',
  message: `${field} does not refer to something that exists and that you can use here.`,
});

export const notFound = (): Failed => ({ ok: false, error: 'not_found', message: 'Not found.' });

/** A cursor that is not one the server made: its shape is wrong, whatever it was meant to be. */
export const invalidCursor = (): Failed => ({
  ok: false,
  error: 'invalid_input',
  message: 'cursor is not valid.',
});
