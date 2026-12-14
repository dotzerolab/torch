// @vitest-environment jsdom
// The Inbox with the real address bar: opening a handoff swaps the list for the handoff, and going back returns to the
// list with the same row selected and focused.
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import { handoff, ME, notification, recipient } from './testing.ts';

const api = vi.hoisted(() => ({
  fetchInbox: vi.fn(),
  fetchNotifications: vi.fn(),
  fetchUnreadCount: vi.fn(),
  archiveNotifications: vi.fn(),
  markRead: vi.fn(),
  takeHandoff: vi.fn(),
  fetchHandoff: vi.fn(),
  fetchThread: vi.fn(),
  setStatus: vi.fn(),
}));
vi.mock('./api.ts', () => api);

const { InboxScreen } = await import('./InboxScreen.tsx');

const H1 = handoff('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
  title: 'Quarterly numbers',
  releasedAt: '2026-01-03T09:00:00.000Z',
  recipients: [recipient(ME, { status: 'new' })],
});
const N1 = notification('n1', { createdAt: '2026-01-02T09:00:00.000Z' });
const N2 = notification('n2', { createdAt: '2026-01-01T09:00:00.000Z' });

const SHELL: ShellState = {
  workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role: 'member' },
  teams: [],
  teamsReady: true,
  team: null,
};

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchInbox.mockResolvedValue([H1]);
  api.fetchNotifications.mockResolvedValue([N1, N2]);
  api.fetchUnreadCount.mockResolvedValue(2);
  api.takeHandoff.mockResolvedValue(H1);
  api.fetchHandoff.mockResolvedValue(H1);
  api.fetchThread.mockResolvedValue([H1]);
  api.markRead.mockResolvedValue(0);
  window.history.replaceState({}, '', '/inbox');
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

const mount = () =>
  render(
    <LocaleProvider locale="en">
      <ToastProvider>
        <ShellContext.Provider value={SHELL}>
          <InboxScreen />
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>,
  );

describe('the Inbox and a handoff in one address space', () => {
  it('opens the handoff on Enter, and Escape returns to the list with the opened row focused', async () => {
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(3));
    await user.keyboard('j{Enter}');
    // The second row is a notification: it opens its issue, which is not this screen.
    expect(window.location.pathname).toBe('/issues/ENG-1');
    act(() => window.history.replaceState({}, '', '/inbox'));

    await user.keyboard('k{Enter}');
    expect(window.location.pathname).toBe(`/inbox/handoffs/${H1.id}`);
    expect(await screen.findByRole('heading', { name: 'Quarterly numbers' })).toBeTruthy();
    expect(screen.queryByTestId('inbox-row')).toBeNull();
    expect(api.takeHandoff).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    expect(window.location.pathname).toBe('/inbox');
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(3));
    const row = screen
      .getAllByTestId('inbox-row')
      .find(
        (candidate) => candidate.getAttribute('data-key') === `handoff:${H1.id}`,
      ) as HTMLElement;
    expect(row.getAttribute('data-selected')).toBe('true');
    expect(within(row).getByRole('button', { name: /Quarterly numbers/ })).toBe(
      document.activeElement,
    );
  });

  it('the keys of the list do nothing while a handoff is open', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', `/inbox/handoffs/${H1.id}`);
    mount();
    await screen.findByRole('heading', { name: 'Quarterly numbers' });
    await user.keyboard('je');
    expect(api.archiveNotifications).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(`/inbox/handoffs/${H1.id}`);
  });
});
