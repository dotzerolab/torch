// The text typed in the palette and what the server found for it. A request is sent 100 ms after the last keystroke and
// never under two characters; each request has its own abort controller, and an answer that is not for the latest text is
// dropped. Everything lives in component state: the hook writes nothing to web storage or to the device.
import { MIN_QUERY_LENGTH, type SearchHitDto } from '@torch/shared/search';
import { useEffect, useState } from 'react';
import { ApiError } from '../api.ts';
import { fetchSearch } from './search-api.ts';

export const SEARCH_DEBOUNCE_MS = 100;

export type SearchStatus = 'idle' | 'loading' | 'ready' | 'offline' | 'error';

type Answer = { hits: SearchHitDto[]; status: SearchStatus; errorCode: string | null };
const IDLE: Answer = { hits: [], status: 'idle', errorCode: null };

export function useSearch(
  workspaceId: string,
  options: { includeArchived: boolean },
): {
  query: string;
  setQuery: (query: string) => void;
  hits: SearchHitDto[];
  status: SearchStatus;
  /** The `error` code of the answer that failed, when `status` is `error`. */
  errorCode: string | null;
} {
  const { includeArchived } = options;
  const [query, setQuery] = useState('');
  const [answer, setAnswer] = useState<Answer>(IDLE);

  // A new workspace is a new search: nothing of the last one stays.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the workspace id is the trigger, not a value read
  useEffect(() => {
    setQuery('');
    setAnswer(IDLE);
  }, [workspaceId]);

  useEffect(() => {
    const text = query.trim();
    if (Array.from(text).length < MIN_QUERY_LENGTH) {
      setAnswer(IDLE);
      return;
    }
    setAnswer((previous) => ({ ...previous, status: 'loading' }));
    const controller = new AbortController();
    let current = true;
    const timer = setTimeout(async () => {
      if (!navigator.onLine) {
        setAnswer((previous) => ({ ...previous, status: 'offline' }));
        return;
      }
      try {
        const result = await fetchSearch(
          workspaceId,
          { q: text, includeArchived },
          controller.signal,
        );
        if (current) setAnswer({ hits: result.hits, status: 'ready', errorCode: null });
      } catch (error) {
        // An aborted request belongs to text that was replaced: its failure is nobody's news.
        if (!current || controller.signal.aborted) return;
        if (error instanceof ApiError && error.code === 'network') {
          setAnswer((previous) => ({ ...previous, status: 'offline' }));
        } else {
          const errorCode = error instanceof ApiError ? error.code : 'unknown';
          setAnswer((previous) => ({ ...previous, status: 'error', errorCode }));
        }
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, workspaceId, includeArchived]);

  return { query, setQuery, ...answer };
}
