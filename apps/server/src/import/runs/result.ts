// The answer of a function of the import service: a value, or the refusal that the routes turn into a status and a code.
import type { ImportErrorCode } from '@torch/shared/import-access';

export type ImportFailureStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 502 | 503;

export type ImportResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ImportErrorCode; status: ImportFailureStatus };

export const done = <T>(value: T): ImportResult<T> => ({ ok: true, value });

export const refuse = (
  code: ImportErrorCode,
  status: ImportFailureStatus,
): ImportResult<never> => ({
  ok: false,
  code,
  status,
});
