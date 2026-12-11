// The hand-written HTTP rows of the permission matrix for the files of handoffs: one `http(...)` row per endpoint case of
// `test/endpoints-handoff-files.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. A file is as private as its handoff:
// the sender and the recipient get the answer whatever their role (a guest included), everybody else gets 404.
import { type HttpRow, http } from './http-row.ts';

const everyone = (endpoint: string, status = 200) => http(endpoint, status, status, status, status);

export const HANDOFF_FILE_HTTP_ROWS: HttpRow[] = [
  everyone('handoff files: init', 201),
  everyone('handoff files: complete (as the uploader)'),
  everyone('handoff files: complete (not the uploader)', 404),
  everyone('handoff files: remove staged (as the uploader)'),
  everyone('handoff files: remove staged (not the uploader)', 404),
  ...(['files', 'manifest', 'url', 'text'] as const).flatMap((route) => [
    everyone(`handoff files: ${route} (as sender)`),
    everyone(`handoff files: ${route} (as recipient)`),
    everyone(`handoff files: ${route} (not a party)`, 404),
  ]),
];
