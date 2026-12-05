// The one error envelope of /api/v1: every answer that is not a success is `{ error, message, details? }` with the
// status of the refusal and `Cache-Control: no-store`, whatever produced it (a refused token, a route that does not
// exist, a body that is too large, a limit, an unexpected error). The flat shape and the codes are the ones of the
// session API (issues/errors.ts), so a client written for one reads the other.
import { errorResponse, type IssueApiError, type IssueErrorCode } from '../issues/errors.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';

export type V1ErrorExtra = Pick<IssueApiError, 'message' | 'details'>;

/** A refusal in the envelope. A 401 also says how to authenticate. */
export function v1Error(
  code: IssueErrorCode,
  status: IssueApiError['status'],
  extra: V1ErrorExtra = {},
): Response {
  const response = errorResponse({ code, status, ...extra });
  if (status === 401) response.headers.set('WWW-Authenticate', 'Bearer');
  return response;
}

/** No such route, or a method the route does not take: the same 404 (a client cannot tell which). */
export const v1NotFound = (): Response => v1Error('not_found', 404);

export const v1InvalidJson = (): Response =>
  v1Error('invalid_input', 400, { message: 'The request body is not valid JSON.' });

export const v1TooLarge = (): Response =>
  v1Error('invalid_input', 413, { message: 'The request body is too large.' });

/**
 * An unexpected error. Name and database code only: the message of a database error carries the statement and its
 * parameters, and a request that failed halfway may have had a token or an email in them.
 */
export function v1OnError(error: Error): Response {
  console.error('unhandled error:', error.name, databaseErrorInfo(error).code ?? '');
  return Response.json(
    { error: 'internal', message: 'Something went wrong on our side.' },
    { status: 500, headers: { 'Cache-Control': 'no-store' } },
  );
}
