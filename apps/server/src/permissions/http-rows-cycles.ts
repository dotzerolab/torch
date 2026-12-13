// The hand-written HTTP rows of the permission matrix for cycles: one `http(...)` row per endpoint case of
// `test/endpoints-cycles.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. Reading follows the team; renaming and
// completing are for anybody who sees the team but a guest (403 for a guest, 404 where the team is hidden).
import { type HttpRow, http } from './http-row.ts';

export const CYCLE_HTTP_ROWS: HttpRow[] = [
  http('cycles: list (public team)', 200, 200, 200, 200),
  http('cycles: list (private team)', 200, 404, 200, 404),
  http('cycles: list (public team with the owner only)', 200, 200, 200, 404),
  http('cycles: read (public team)', 200, 200, 200, 200),
  http('cycles: read (private team)', 200, 404, 200, 404),
  http('cycles: rename (public team)', 200, 200, 200, 403),
  http('cycles: rename (private team)', 200, 404, 200, 404),
  http('cycles: complete (public team)', 200, 200, 200, 403),
  http('cycles: complete (private team)', 200, 404, 200, 404),
];
