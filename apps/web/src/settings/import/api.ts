// The calls of the import screen, one function per server route (`apps/server/src/import/runs/routes.ts`). Plain `fetch`
// answers, kept nowhere: no query or mutation cache holds an answer, and the one call that carries the key of the other tool
// (`connectToLinear`) is the only place the key leaves the page. Nothing here ever receives the key back.
import type {
  ImportConnectAnswer,
  ImportFinishAnswer,
  ImportNotesPage,
  ImportRunAnswer,
  ImportRunDetail,
  ImportStartInput,
  ImportState,
} from '@torch/shared/import-access';
import { apiFetch } from '../../api.ts';

const base = (workspaceId: string) => `/api/w/${workspaceId}/import`;

export const fetchImportState = (workspaceId: string) => apiFetch<ImportState>(base(workspaceId));

/** Sends the key once; the answer lists the teams the key sees. */
export const connectToLinear = (workspaceId: string, apiKey: string) =>
  apiFetch<ImportConnectAnswer>(`${base(workspaceId)}/connection`, {
    method: 'POST',
    body: JSON.stringify({ apiKey }),
  });

export const disconnectFromLinear = (workspaceId: string) =>
  apiFetch<undefined>(`${base(workspaceId)}/connection`, { method: 'DELETE' });

export const startImportRun = (workspaceId: string, input: ImportStartInput) =>
  apiFetch<ImportRunAnswer>(`${base(workspaceId)}/runs`, {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const fetchImportRun = (workspaceId: string, runId: string) =>
  apiFetch<ImportRunDetail>(`${base(workspaceId)}/runs/${encodeURIComponent(runId)}`);

/** One page of the lines of a report: all of them, or those with one `code`. */
export function fetchImportNotes(
  workspaceId: string,
  runId: string,
  opts: { code?: string; cursor?: string } = {},
): Promise<ImportNotesPage> {
  const query = new URLSearchParams();
  if (opts.code) query.set('code', opts.code);
  if (opts.cursor) query.set('cursor', opts.cursor);
  const text = query.toString();
  return apiFetch<ImportNotesPage>(
    `${base(workspaceId)}/runs/${encodeURIComponent(runId)}/notes${text ? `?${text}` : ''}`,
  );
}

export const cancelImportRun = (workspaceId: string, runId: string) =>
  apiFetch<ImportRunAnswer>(`${base(workspaceId)}/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
  });

export const finishImportMove = (workspaceId: string, teamIds: string[]) =>
  apiFetch<ImportFinishAnswer>(`${base(workspaceId)}/finish`, {
    method: 'POST',
    body: JSON.stringify({ teamIds }),
  });
