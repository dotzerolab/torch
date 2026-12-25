// What a person reads for each answer of the import routes: one text per code, in both languages. The server's own words are
// English developer text and are never shown for a code this file knows.

import type { Locale } from '@torch/shared/i18n';
import { t } from '@torch/shared/i18n';
import { IMPORT_ERROR_CODES, type ImportErrorCode } from '@torch/shared/import-access';
import { ApiError } from '../../api.ts';
import { adminFailureMessage } from '../../errors.ts';

const KNOWN: ReadonlySet<string> = new Set(IMPORT_ERROR_CODES);

/** The code of a refusal of the import routes, or null for anything else (no answer at all, another screen's code). */
export function importErrorCode(error: unknown): ImportErrorCode | null {
  return error instanceof ApiError && KNOWN.has(error.code)
    ? (error.code as ImportErrorCode)
    : null;
}

/**
 * The plain words for what went wrong. `busy`, `sign_in_again`, `unauthorized` and `tls_checks_off` each have their own
 * sentence; so has every other code of the import routes. The key is never part of an error, so nothing here can show it.
 */
export function importErrorMessage(locale: Locale, error: unknown): string {
  const code = importErrorCode(error);
  if (code === null) return adminFailureMessage(locale, error);
  if (
    code === 'rate_limited' &&
    error instanceof ApiError &&
    error.retryAfterSeconds !== undefined
  ) {
    return t(locale, 'import.error.rate_limited.wait', {
      minutes: String(Math.max(1, Math.ceil(error.retryAfterSeconds / 60))),
    });
  }
  return t(locale, `import.error.${code}`);
}

/** An error as the page shows it: the words, and whether the way on is to sign in again (the sign-in is older than an hour). */
export type Failure = { message: string; signIn: boolean };

export const failureOf = (locale: Locale, error: unknown): Failure => ({
  message: importErrorMessage(locale, error),
  signIn: importErrorCode(error) === 'sign_in_again',
});
