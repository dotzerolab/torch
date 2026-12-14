// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoff, ME, notification, recipient } from './testing.ts';

const api = vi.hoisted(() => ({
  fetchInbox: vi.fn(),
  fetchNotifications: vi.fn(),
  fetchUnreadCount: vi.fn(),
}));
vi.mock('./api.ts', () => api);

const { useUnreadCount } = await import('./useUnreadCount.ts');
const { refreshInbox } = await import('./refresh.ts');

const fresh = (id: string) => handoff(id, { recipients: [recipient(ME, { status: 'new' })] });
const opened = (id: string) => handoff(id, { recipients: [recipient(ME, { status: 'working' })] });

beforeEach(() => {
  api.fetchInbox.mockReset().mockResolvedValue([]);
  api.fetchNotifications.mockReset().mockResolvedValue([]);
  api.fetchUnreadCount.mockReset().mockResolvedValue(0);
});
afterEach(cleanup);

const mount = () => renderHook(() => useUnreadCount('w', 'me'));

describe('useUnreadCount', () => {
  it('is 0 until the server answers', () => {
    const { result } = mount();
    expect(result.current).toBe(0);
  });

  it('adds the unread notifications and the handoffs not opened yet', async () => {
    api.fetchUnreadCount.mockResolvedValue(3);
    api.fetchInbox.mockResolvedValue([fresh('a'), opened('b'), fresh('c')]);
    const { result } = mount();
    // No unread "received" notification in the first page: nothing to take off.
    await waitFor(() => expect(result.current).toBe(5));
  });

  it('counts a new handoff once when its "received" notification is unread too', async () => {
    api.fetchUnreadCount.mockResolvedValue(2);
    api.fetchInbox.mockResolvedValue([fresh('a')]);
    api.fetchNotifications.mockResolvedValue([
      notification('n1', { kind: 'handoff_received', handoff: { id: 'a', number: 1, title: 'x' } }),
      notification('n2'),
    ]);
    const { result } = mount();
    await waitFor(() => expect(result.current).toBe(2));
    expect(api.fetchNotifications).toHaveBeenCalledWith('w', { unreadOnly: true });
  });

  it('does not read the notification list when one of the two counts is zero', async () => {
    api.fetchUnreadCount.mockResolvedValue(0);
    api.fetchInbox.mockResolvedValue([fresh('a')]);
    const { result } = mount();
    await waitFor(() => expect(result.current).toBe(1));
    expect(api.fetchNotifications).not.toHaveBeenCalled();
  });

  it('keeps the last number when a read fails, and reads again on focus and on a local action', async () => {
    api.fetchUnreadCount.mockResolvedValue(4);
    const { result } = mount();
    await waitFor(() => expect(result.current).toBe(4));

    api.fetchUnreadCount.mockRejectedValue(new Error('down'));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(api.fetchUnreadCount).toHaveBeenCalledTimes(2));
    expect(result.current).toBe(4);

    api.fetchUnreadCount.mockResolvedValue(1);
    act(() => refreshInbox());
    await waitFor(() => expect(result.current).toBe(1));
  });
});
