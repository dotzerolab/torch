// The hand-written HTTP rows of the permission matrix for cycles: one `http(...)` row per endpoint case of
// `test/endpoints-cycles.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. The slice that adds the routes appends its rows here.
import type { HttpRow } from './http-row.ts';

export const CYCLE_HTTP_ROWS: HttpRow[] = [];
