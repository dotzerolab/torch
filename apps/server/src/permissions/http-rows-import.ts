// The hand-written HTTP rows of the permission matrix for what an import brings in: one `http(...)` row per endpoint case of
// `test/endpoints-import.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. Statuses are in the order owner, admin, member, guest.
import { type HttpRow, http } from './http-row.ts';

export const IMPORT_HTTP_ROWS: HttpRow[] = [
  // A file is read through a redirect (302) by the people who see the text it belongs to; everybody else gets 404.
  http('embedded files: read (issue, public team)', 302, 302, 302, 302),
  http('embedded files: read (issue, private team)', 302, 404, 302, 404),
  http('embedded files: read (issue, public team with the owner only)', 302, 302, 302, 404),
  http('embedded files: read (document, public team)', 302, 302, 302, 302),
  http('embedded files: read (document, private team)', 302, 404, 302, 404),
  http('embedded files: read (document, public team with the owner only)', 302, 302, 302, 404),
  http('embedded files: read (project, public team)', 302, 302, 302, 302),
  http('embedded files: read (project, private team only)', 302, 404, 302, 404),
  http('embedded files: read (project, mixed teams)', 302, 302, 302, 404),
  http('embedded files: read (project update)', 302, 302, 302, 302),
  http('embedded files: read (initiative)', 302, 302, 302, 404),
];
