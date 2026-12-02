// The contract of issue search: the query-string parameters the route accepts and the answer it gives. One definition for
// the server (validation) and the web (the request it builds and the hits it draws).
// No Node imports: this file reaches the browser bundle.
import { z } from 'zod';

export const MIN_QUERY_LENGTH = 2;
/** The longest query, in characters. Checked before anything reaches the database. */
export const MAX_QUERY_LENGTH = 200;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;

/**
 * The query string of `GET /w/:workspaceId/search`. Every value arrives as text: `includeArchived` is `true` or
 * `false`, `limit` an integer from 1 to 50. Strict: an unknown key is an error.
 */
export const searchParams = z.strictObject({
  q: z.string().trim().min(MIN_QUERY_LENGTH).max(MAX_QUERY_LENGTH),
  teamId: z.guid().toLowerCase().optional(),
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_SEARCH_LIMIT))
    .default(DEFAULT_SEARCH_LIMIT),
});

export type SearchParams = {
  q: string;
  teamId?: string | undefined;
  includeArchived: boolean;
  limit: number;
};

/** What a hit matched: the identifier (`ENG-12`), the title or, failing both, the description. */
export type SearchMatch = 'identifier' | 'title' | 'description';

/**
 * A piece of text with the ranges to highlight: `marks` are `[start, end)` offsets in UTF-16 code units of `text`. Data,
 * not markup: the page draws `<mark>` around text nodes, no HTML string ever crosses the API.
 */
export type SearchSnippet = { text: string; marks: [number, number][] };

export type SearchHitDto = {
  kind: 'issue';
  id: string;
  teamId: string;
  identifier: string;
  title: string;
  priority: number;
  archived: boolean;
  state: { name: string; type: string; color: string | null };
  match: SearchMatch;
  snippet: SearchSnippet | null;
  updatedAt: string;
};

export type SearchResultDto = { hits: SearchHitDto[] };
