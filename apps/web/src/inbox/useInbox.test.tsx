// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoff, notification } from './testing.ts';

const api = vi.hoisted(() => ({
  fetchInbox: vi.fn(),
  fetchNotifications: vi.fn(),
  fetchUnreadCount: vi.fn(),
}));
vi.mock('./api.ts', () => api);

const { useInbox } = await import('./useInbox.ts');
const { refreshInbox } = await import('./refresh.ts');

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  api.fetchInbox.mockReset().mockResolvedValue([handoff('h1')]);
  api.fetchNotifications.mockReset().mockResolvedValue([notification('n1')]);
  setVisibility('visible');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const mount = (includeClosed = false) =>
  renderHook(() => useInbox('w', { memberId: 'me', includeClosed }));

describe('useInbox', () => {
  it('is loading until both answers are in, then has the merged items', async () => {
    const { result } = mount();
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items.map((item) => item.key).sort()).toEqual([
      'handoff:h1',
      'notification:n1',
    ]);
    expect(api.fetchInbox).toHaveBeenCalledWith('w', { includeClosed: false });
  });

  it('asks for the closed handoffs only when told to', async () => {
    mount(true);
    await waitFor(() => expect(api.fetchInbox).toHaveBeenCalledWith('w', { includeClosed: true }));
  });

  it('reads again when the window gets focus and when an action says something changed', async () => {
    const { result } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(api.fetchInbox).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(api.fetchInbox).toHaveBeenCalledTimes(2));

    act(() => refreshInbox());
    await waitFor(() => expect(api.fetchInbox).toHaveBeenCalledTimes(3));
  });

  it('refreshes every 30 seconds while the tab is visible, and does not poll while it is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const { result } = mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.loading).toBe(false);
    expect(api.fetchInbox).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.fetchInbox).toHaveBeenCalledTimes(2);

    act(() => setVisibility('hidden'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(api.fetchInbox).toHaveBeenCalledTimes(2);

    // Coming back reads at once, then the timer goes on.
    await act(async () => {
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.fetchInbox).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.fetchInbox).toHaveBeenCalledTimes(4);
  });

  it('keeps the last answer when a read fails, and says so', async () => {
    const { result } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));

    api.fetchInbox.mockRejectedValue(new Error('down'));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).not.toBeNull();
    expect(result.current.items).toHaveLength(2);

    api.fetchInbox.mockResolvedValue([handoff('h1'), handoff('h2')]);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.items).toHaveLength(3);
  });

  it('shows the error with no items when the very first read fails', async () => {
    api.fetchInbox.mockRejectedValue(new Error('down'));
    const { result } = mount();
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.loading).toBe(false);
    expect(result.current.items).toEqual([]);
  });

  it('ignores an answer that arrives after a newer one', async () => {
    let slow: (value: ReturnType<typeof handoff>[]) => void = () => {};
    api.fetchInbox.mockReset();
    api.fetchInbox.mockImplementationOnce(() => new Promise((resolve) => (slow = resolve)));
    api.fetchInbox.mockResolvedValue([handoff('fresh')]);
    const { result } = mount();
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.items.some((item) => item.id === 'fresh')).toBe(true);
    await act(async () => {
      slow([handoff('stale')]);
    });
    expect(result.current.items.some((item) => item.id === 'stale')).toBe(false);
  });
});
