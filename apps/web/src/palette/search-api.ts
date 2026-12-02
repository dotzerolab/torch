// The one request of the palette: `GET /api/w/:workspaceId/search`. Nothing is kept: the answer is for the person who asked
// and for the screen that is open, so it lives in component state and is never written to web storage or the device.
import type { SearchResultDto } from '@torch/shared/search';
import { apiFetch } from '../api.ts';

export type SearchRequest = { q: string; teamId?: string; includeArchived?: boolean };

export function fetchSearch(
  workspaceId: string,
  params: SearchRequest,
  signal: AbortSignal,
): Promise<SearchResultDto> {
  const query = new URLSearchParams({ q: params.q });
  if (params.teamId) query.set('teamId', params.teamId);
  if (params.includeArchived) query.set('includeArchived', 'true');
  return apiFetch<SearchResultDto>(`/api/w/${encodeURIComponent(workspaceId)}/search?${query}`, {
    signal,
  });
}
