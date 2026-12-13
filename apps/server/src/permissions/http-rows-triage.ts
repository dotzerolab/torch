// The hand-written HTTP rows of the permission matrix for the triage queue: one `http(...)` row per endpoint case of
// `test/endpoints-triage.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. The slice that adds the routes appends its rows here.
import { type HttpRow, http } from './http-row.ts';

export const TRIAGE_HTTP_ROWS: HttpRow[] = [
  // Working the queue of a team: anybody but a guest who sees the team (owner, admin, member, guest).
  http('triage: accept', 200, 200, 200, 403),
  http('triage: accept (private team)', 200, 404, 200, 404),
  http('triage: accept (owner-only team)', 200, 200, 200, 404),
  http('triage: decline', 200, 200, 200, 403),
  http('triage: mark duplicate', 200, 200, 200, 403),
  http('triage: counts', 200, 200, 200, 200),
];
