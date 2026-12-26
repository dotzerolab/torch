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

  // The import is for owners and administrators; everybody below is refused (403) before anything else is read.
  http('import: state', 200, 200, 403, 403),
  http('import: connect', 200, 200, 403, 403),
  http('import: disconnect', 200, 200, 403, 403),
  http('import: start a dry run', 201, 201, 403, 403),
  http('import: start an import', 201, 201, 403, 403),
  http('import: read a run', 200, 200, 403, 403),
  http('import: read the notes of a run', 200, 200, 403, 403),
  http('import: cancel a run', 200, 200, 403, 403),
  http('import: finish the move of a team', 200, 200, 403, 403),
];
