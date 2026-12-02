// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import type { SearchHitDto, SearchResultDto } from '@torch/shared/search';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { fetchSearch } from './search-api.ts';
import { useSearch } from './useSearch.ts';

vi.mock('./search-api.ts', () => ({ fetchSearch: vi.fn() }));
const fetchMock = vi.mocked(fetchSearch);

const hit = (identifier: string): SearchHitDto => ({
  kind: 'issue',
  id: identifier,
  teamId: 't1',
  identifier,
  title: `Title of ${identifier}`,
  priority: 0,
  archived: false,
  state: { name: 'Todo', type: 'unstarted', color: '#aaaaaa' },
  match: 'title',
  snippet: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
});
const answer = (...identifiers: string[]): SearchResultDto => ({ hits: identifiers.map(hit) });

/** A promise the test settles by hand, so it decides in which order answers arrive. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => vi.useRealTimers());

const type = (result: { current: ReturnType<typeof useSearch> }, text: string) =>
  act(() => result.current.setQuery(text));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('useSearch', () => {
  it('sends nothing for one character, and one request two characters after the debounce', async () => {
    fetchMock.mockResolvedValue(answer('ENG-1'));
    const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));

    type(result, 'a');
    await wait(500);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBe('idle');

    type(result, 'ab');
    await wait(99);
    expect(fetchMock).not.toHaveBeenCalled();
    await wait(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('w1');
    expect(fetchMock.mock.calls[0]?.[1]).toEqual({ q: 'ab', includeArchived: false });
    expect(result.current.status).toBe('ready');
    expect(result.current.hits.map((h) => h.identifier)).toEqual(['ENG-1']);
  });

  it('sends one request for a burst of typing', async () => {
    fetchMock.mockResolvedValue(answer());
    const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));

    type(result, 'ab');
    await wait(50);
    type(result, 'abc');
    await wait(50);
    type(result, 'abcd');
    await wait(100);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ q: 'abcd' });
  });

  it('ignores an older, slower answer for "ab" that arrives after the answer for "abc"', async () => {
    const slow = deferred<SearchResultDto>();
    const fast = deferred<SearchResultDto>();
    fetchMock.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));

    type(result, 'ab');
    await wait(100);
    type(result, 'abc');
    await wait(100);
    await act(async () => fast.resolve(answer('NEW-1')));
    await act(async () => slow.resolve(answer('OLD-1')));

    expect(result.current.hits.map((h) => h.identifier)).toEqual(['NEW-1']);
    expect(result.current.status).toBe('ready');
  });

  it('aborts the request of the text that was replaced', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));

    type(result, 'ab');
    await wait(100);
    const first = fetchMock.mock.calls[0]?.[2] as AbortSignal;
    type(result, 'abc');

    expect(first.aborted).toBe(true);
  });

  it('clears the hits when the text goes back under two characters', async () => {
    fetchMock.mockResolvedValue(answer('ENG-1'));
    const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));
    type(result, 'ab');
    await wait(100);
    expect(result.current.hits).toHaveLength(1);

    type(result, 'a');

    expect(result.current.hits).toEqual([]);
    expect(result.current.status).toBe('idle');
  });

  it('sends the include-archived choice and searches again when it changes', async () => {
    fetchMock.mockResolvedValue(answer());
    const { result, rerender } = renderHook(
      (props: { includeArchived: boolean }) => useSearch('w1', props),
      { initialProps: { includeArchived: false } },
    );
    type(result, 'ab');
    await wait(100);

    rerender({ includeArchived: true });
    await wait(100);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]).toEqual({ q: 'ab', includeArchived: true });
  });

  it('is offline, without a request, when the browser is offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));

    type(result, 'ab');
    await wait(100);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBe('offline');
  });

  it('is offline when the request cannot be made', async () => {
    fetchMock.mockRejectedValue(new ApiError(0, 'network', 'The server could not be reached.'));
    const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));

    type(result, 'ab');
    await wait(100);

    expect(result.current.status).toBe('offline');
  });

  it.each([429, 503, 500])(
    'is an error with the code for a %s, keeping the hits it had',
    async (status) => {
      fetchMock.mockResolvedValueOnce(answer('ENG-1'));
      fetchMock.mockRejectedValueOnce(new ApiError(status, `code_${status}`, 'refused'));
      const { result } = renderHook(() => useSearch('w1', { includeArchived: false }));
      type(result, 'ab');
      await wait(100);

      type(result, 'abc');
      await wait(100);

      expect(result.current.status).toBe('error');
      expect(result.current.errorCode).toBe(`code_${status}`);
      expect(result.current.hits.map((h) => h.identifier)).toEqual(['ENG-1']);
    },
  );

  it('forgets the answer and the pending request when the workspace changes', async () => {
    fetchMock.mockResolvedValue(answer('ENG-1'));
    const { result, rerender } = renderHook(
      (props: { workspaceId: string }) => useSearch(props.workspaceId, { includeArchived: false }),
      { initialProps: { workspaceId: 'w1' } },
    );
    type(result, 'ab');
    await wait(100);

    rerender({ workspaceId: 'w2' });

    expect(result.current.query).toBe('');
    expect(result.current.hits).toEqual([]);
    expect(result.current.status).toBe('idle');
  });
});
