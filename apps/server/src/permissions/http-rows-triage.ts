// The hand-written HTTP rows of the permission matrix for the triage queue: one `http(...)` row per endpoint case of
// `test/endpoints-triage.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. The slice that adds the routes appends its rows here.
import type { HttpRow } from './http-row.ts';

export const TRIAGE_HTTP_ROWS: HttpRow[] = [];
