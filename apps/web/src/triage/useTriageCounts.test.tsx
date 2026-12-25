// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';

const api = vi.hoisted(() => ({
  sendTriage: vi.fn(),
  fetchTriageCounts: vi.fn(),
}));
vi.mock('./triage-api.ts', () => api);

const { refreshTriageCounts, useTriageCounts } = await import('./useTriageCounts.ts');

const team = (id: string, triage: boolean): SyncedTeam => ({
  id,
  workspace_id: 'w',
  key: id.toUpperCase(),
  name: id,
  private: false,
  cycles_enabled: false,
  triage_enabled: triage,
  estimate_scale: 'fibonacci',
  moving_from: null,
});

const shellOf = (role: 'member' | 'guest', teams: SyncedTeam[]): ShellState => ({
  workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
  teams,
  teamsReady: true,
  team: teams[0] ?? null,
});
const wrap =
  (shell: ShellState) =>
  ({ children }: { children: ReactNode }) => (
    <ShellContext.Provider value={shell}>{children}</ShellContext.Provider>
  );

beforeEach(() => {
  api.fetchTriageCounts.mockReset();
  api.fetchTriageCounts.mockResolvedValue([{ teamId: 'a', count: 2 }]);
});
afterEach(cleanup);

describe('useTriageCounts', () => {
  it('is empty until the server answers, then has the counts', async () => {
    const { result } = renderHook(() => useTriageCounts(), {
      wrapper: wrap(shellOf('member', [team('a', true)])),
    });

    expect(result.current.counts).toEqual([]);
    await waitFor(() => expect(result.current.counts).toEqual([{ teamId: 'a', count: 2 }]));
    expect(api.fetchTriageCounts).toHaveBeenCalledWith('w');
  });

  it('reads the counts again when the window gets focus, and when an action says the queue changed', async () => {
    const { result } = renderHook(() => useTriageCounts(), {
      wrapper: wrap(shellOf('member', [team('a', true)])),
    });
    await waitFor(() => expect(api.fetchTriageCounts).toHaveBeenCalledTimes(1));

    api.fetchTriageCounts.mockResolvedValue([{ teamId: 'a', count: 1 }]);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(result.current.counts).toEqual([{ teamId: 'a', count: 1 }]));
    expect(api.fetchTriageCounts).toHaveBeenCalledTimes(2);

    api.fetchTriageCounts.mockResolvedValue([{ teamId: 'a', count: 0 }]);
    act(() => refreshTriageCounts());
    await waitFor(() => expect(result.current.counts).toEqual([{ teamId: 'a', count: 0 }]));
  });

  it('asks nothing of a guest, or of a workspace where no team has triage on', () => {
    renderHook(() => useTriageCounts(), { wrapper: wrap(shellOf('guest', [team('a', true)])) });
    renderHook(() => useTriageCounts(), { wrapper: wrap(shellOf('member', [team('a', false)])) });

    expect(api.fetchTriageCounts).not.toHaveBeenCalled();
  });

  it('keeps the last counts when a read fails', async () => {
    const { result } = renderHook(() => useTriageCounts(), {
      wrapper: wrap(shellOf('member', [team('a', true)])),
    });
    await waitFor(() => expect(result.current.counts).toHaveLength(1));

    api.fetchTriageCounts.mockRejectedValue(new Error('offline'));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(api.fetchTriageCounts).toHaveBeenCalledTimes(2));

    expect(result.current.counts).toEqual([{ teamId: 'a', count: 2 }]);
  });

  it('is empty outside a shell', () => {
    const { result } = renderHook(() => useTriageCounts());

    expect(result.current.counts).toEqual([]);
    expect(api.fetchTriageCounts).not.toHaveBeenCalled();
  });
});
