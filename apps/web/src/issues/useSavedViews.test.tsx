// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { DEFAULT_DISPLAY, type SavedViewDto } from '@torch/shared/views';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';

const api = vi.hoisted(() => ({
  views: vi.fn(),
  createView: vi.fn(),
  updateView: vi.fn(),
  deleteView: vi.fn(),
}));
vi.mock('../settings/admin-api.ts', () => ({ adminApi: api }));

const { useSavedViews, resetSavedViews } = await import('./useSavedViews.ts');

const view = (id: string, name: string, over: Partial<SavedViewDto> = {}): SavedViewDto => ({
  id,
  teamId: 't1',
  ownerId: 'me',
  name,
  filters: {},
  display: DEFAULT_DISPLAY,
  shared: false,
  createdAt: '2026-12-02T09:00:00Z',
  updatedAt: '2026-12-02T09:00:00Z',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetSavedViews();
});

describe('useSavedViews', () => {
  it('reads the views of the team on mount and says when they are there', async () => {
    api.views.mockResolvedValue({ views: [view('v1', 'Mine')] });

    const { result } = renderHook(() => useSavedViews('w1', 't1'));
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(api.views).toHaveBeenCalledWith('w1', 't1');
    expect(result.current.views.map((entry) => entry.name)).toEqual(['Mine']);
  });

  it('list refetches after create, and the new view is in it', async () => {
    api.views.mockResolvedValueOnce({ views: [] });
    api.createView.mockResolvedValue({ view: view('v2', 'Urgent mine') });
    api.views.mockResolvedValueOnce({ views: [view('v2', 'Urgent mine')] });
    const { result } = renderHook(() => useSavedViews('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    let made: SavedViewDto | undefined;
    await act(async () => {
      made = await result.current.create({
        name: 'Urgent mine',
        filters: { priority: [1] },
        display: DEFAULT_DISPLAY,
        shared: false,
      });
    });

    expect(made?.id).toBe('v2');
    expect(api.createView).toHaveBeenCalledWith('w1', {
      name: 'Urgent mine',
      teamId: 't1',
      filters: { priority: [1] },
      display: DEFAULT_DISPLAY,
      shared: false,
    });
    expect(api.views).toHaveBeenCalledTimes(2);
    expect(result.current.views.map((entry) => entry.id)).toEqual(['v2']);
  });

  it('update and remove go to the server and read the list again', async () => {
    api.views.mockResolvedValue({ views: [view('v1', 'Mine')] });
    api.updateView.mockResolvedValue({ view: view('v1', 'Renamed') });
    api.deleteView.mockResolvedValue({ id: 'v1' });
    const { result } = renderHook(() => useSavedViews('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.update('v1', { name: 'Renamed' });
    });
    await act(async () => {
      await result.current.remove('v1');
    });

    expect(api.updateView).toHaveBeenCalledWith('w1', 'v1', { name: 'Renamed' });
    expect(api.deleteView).toHaveBeenCalledWith('w1', 'v1');
    expect(api.views).toHaveBeenCalledTimes(3);
  });

  it('reads the list again when the window gets focus and when the connection comes back', async () => {
    api.views.mockResolvedValue({ views: [] });
    const { result } = renderHook(() => useSavedViews('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });

    expect(api.views).toHaveBeenCalledTimes(3);
  });

  it('offline it shows the last list of this visit, and stays ready', async () => {
    api.views.mockResolvedValueOnce({ views: [view('v1', 'Mine')] });
    const { result } = renderHook(() => useSavedViews('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    api.views.mockRejectedValue(new ApiError(0, 'network', 'down'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    expect(result.current.ready).toBe(true);
    expect(result.current.views.map((entry) => entry.id)).toEqual(['v1']);
    expect(result.current.failed).toBe(true);
  });

  it('a team the person cannot see (404) leaves an empty list and says the team is gone', async () => {
    api.views.mockRejectedValue(new ApiError(404, 'not_found', 'Not found.'));

    const { result } = renderHook(() => useSavedViews('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(result.current.views).toEqual([]);
    expect(result.current.teamGone).toBe(true);
  });

  it('another team has its own list; the last one read is kept for the page', async () => {
    api.views.mockImplementation(async (_ws: string, team: string) => ({
      views: [view(`v-${team}`, team, { teamId: team })],
    }));
    const first = renderHook(() => useSavedViews('w1', 't1'));
    await waitFor(() => expect(first.result.current.ready).toBe(true));
    first.unmount();

    const second = renderHook(() => useSavedViews('w1', 't2'));
    await waitFor(() => expect(second.result.current.ready).toBe(true));
    const back = renderHook(() => useSavedViews('w1', 't1'));

    expect(second.result.current.views.map((entry) => entry.id)).toEqual(['v-t2']);
    // Back on the first team the earlier list shows at once, while it is read again.
    expect(back.result.current.ready).toBe(true);
    expect(back.result.current.views.map((entry) => entry.id)).toEqual(['v-t1']);
  });
});
