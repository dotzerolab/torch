// The hand-written HTTP rows of the permission matrix for projects, milestones, project updates and initiatives: one `http(...)` row per endpoint case of
// `test/endpoints-projects.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. The slice that adds the routes appends its rows here.
import type { HttpRow } from './http-row.ts';

export const PROJECT_HTTP_ROWS: HttpRow[] = [];
