// What a person reads when a handoff call was refused. The server's own texts are English developer fallbacks, so each
// known code has an EN and IT text; only a code this version of the web does not know shows the server text.
import type { Locale } from '@torch/shared/i18n';
import { t } from '@torch/shared/i18n';
import { ApiError } from '../api.ts';
import { mutationErrorMessage } from '../errors.ts';

const CODES: ReadonlySet<string> = new Set([
  'not_found',
  'forbidden',
  'invalid_transition',
  'not_released',
  'already_released',
  'nudge_too_soon',
  'rate_limited',
  'unauthenticated',
  'invalid_input',
  'invalid_recipient',
  'invalid_attachment',
  'idempotency_key_reused',
  'file_too_large',
  'file_rejected',
  'storage_unavailable',
  'too_many_attachments',
]);

/** How many whole minutes to wait: rounded up, so the person is never told to try too early. */
export const minutesToWait = (seconds: number): number => Math.max(1, Math.ceil(seconds / 60));

export function handoffErrorMessage(locale: Locale, error: unknown): string {
  if (error instanceof ApiError && CODES.has(error.code)) {
    return t(locale, `handoff.error.${error.code}`);
  }
  return mutationErrorMessage(locale, error);
}
