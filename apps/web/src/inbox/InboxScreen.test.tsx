// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { ShortcutHelp } from '../keys/ShortcutHelp.tsx';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import { handoff, ME, notification, recipient } from './testing.ts';
import type { HandoffDto, NotificationDto } from './types.ts';

const api = vi.hoisted(() => ({
  fetchInbox: vi.fn(),
  fetchNotifications: vi.fn(),
  fetchUnreadCount: vi.fn(),
  archiveNotifications: vi.fn(),
  markRead: vi.fn(),
}));
vi.mock('./api.ts', () => api);

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { InboxScreen } = await import('./InboxScreen.tsx');

const H1 = handoff('h1', {
  title: 'Quarterly numbers',
  releasedAt: '2026-01-03T09:00:00.000Z',
  recipients: [recipient(ME, { status: 'new', nudgeCount: 2 })],
});
const N1 = notification('n1', { createdAt: '2026-01-02T09:00:00.000Z' });
const N2 = notification('n2', {
  kind: 'assigned',
  createdAt: '2026-01-01T09:00:00.000Z',
  issue: { id: 'i2', identifier: 'ENG-2', title: 'Second' },
});

const SHELL: ShellState = {
  workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role: 'member' },
  teams: [],
  teamsReady: true,
  team: null,
};

function Screen({ extra }: { extra?: React.ReactNode }) {
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <ShellContext.Provider value={SHELL}>
          <InboxScreen />
          <ShortcutHelp />
          {extra}
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>
  );
}

function serve(handoffs: HandoffDto[], notifications: NotificationDto[]) {
  api.fetchInbox.mockResolvedValue(handoffs);
  api.fetchNotifications.mockResolvedValue(notifications);
  api.fetchUnreadCount.mockResolvedValue(notifications.filter((n) => n.readAt === null).length);
}

const rows = () => screen.getAllByTestId('inbox-row');
const selected = () =>
  rows()
    .find((row) => row.getAttribute('data-selected') === 'true')
    ?.getAttribute('data-key');

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  nav.navigate.mockReset();
  api.archiveNotifications.mockResolvedValue(1);
  api.markRead.mockResolvedValue(1);
  serve([H1], [N1, N2]);
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(cleanup);

async function ready() {
  render(<Screen />);
  await waitFor(() => expect(rows()).toHaveLength(3));
}

describe('the Inbox screen: new handoff', () => {
  it('has a button that opens the composer', async () => {
    api.fetchInbox.mockResolvedValue([]);
    api.fetchNotifications.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(await screen.findByRole('button', { name: 'New handoff' }));
    expect(nav.navigate).toHaveBeenCalledWith('/inbox/new');
  });
});

describe('the Inbox screen', () => {
  it('lists handoffs and notifications newest first, with who, what, state and nudges', async () => {
    await ready();
    expect(rows().map((row) => row.getAttribute('data-key'))).toEqual([
      'handoff:h1',
      'notification:n1',
      'notification:n2',
    ]);
    const first = rows()[0] as HTMLElement;
    expect(within(first).getByText('Quarterly numbers')).toBeTruthy();
    expect(within(first).getByText('Ann Sender')).toBeTruthy();
    expect(within(first).getByText('New')).toBeTruthy();
    expect(within(first).getByText('Nudged 2 times')).toBeTruthy();
    expect(
      within(rows()[1] as HTMLElement).getByText('Ann Sender mentioned you in ENG-1'),
    ).toBeTruthy();
    expect(
      within(rows()[2] as HTMLElement).getByText('Ann Sender assigned ENG-2 to you'),
    ).toBeTruthy();
  });

  it('j and k move and wrap at the ends', async () => {
    const user = userEvent.setup();
    await ready();
    expect(selected()).toBe('handoff:h1');
    await user.keyboard('j');
    expect(selected()).toBe('notification:n1');
    await user.keyboard('jj');
    expect(selected()).toBe('handoff:h1');
    await user.keyboard('k');
    expect(selected()).toBe('notification:n2');
    await user.keyboard('k');
    expect(selected()).toBe('notification:n1');
  });

  it('Enter opens the selected item: a handoff in the Inbox, a notification at its issue (and reads it)', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('{Enter}');
    expect(nav.navigate).toHaveBeenLastCalledWith('/inbox/handoffs/h1');

    await user.keyboard('j{Enter}');
    expect(nav.navigate).toHaveBeenLastCalledWith('/issues/ENG-1');
    expect(api.markRead).toHaveBeenCalledWith('w', ['n1']);
  });

  it('Enter on a button does what the button does, not open the row', async () => {
    const user = userEvent.setup();
    await ready();
    await user.tab();
    const tab = screen.getByRole('button', { name: 'Handoffs' });
    tab.focus();
    await user.keyboard('{Enter}');
    expect(rows()).toHaveLength(1);
    expect(nav.navigate).not.toHaveBeenCalled();
  });

  it('e archives a notification and selects the next', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('j');
    expect(selected()).toBe('notification:n1');
    api.fetchNotifications.mockResolvedValue([N2]);
    await user.keyboard('e');
    await waitFor(() => expect(api.archiveNotifications).toHaveBeenCalledWith('w', ['n1']));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(selected()).toBe('notification:n2');
    expect(screen.getByTestId('inbox-announcement').textContent).toContain('Archived.');
  });

  it('e on a handoff opens it: a handoff has no direct done', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('e');
    expect(api.archiveNotifications).not.toHaveBeenCalled();
    expect(nav.navigate).toHaveBeenLastCalledWith('/inbox/handoffs/h1');
  });

  it('u marks the selected notification read', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('ju');
    await waitFor(() => expect(api.markRead).toHaveBeenCalledWith('w', ['n1']));
  });

  it('Shift+A marks all read, but only after a confirm', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('{Shift>}A{/Shift}');
    const dialog = await screen.findByRole('dialog', { name: 'Mark everything as read?' });
    expect(api.markRead).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(api.markRead).toHaveBeenCalledWith('w', 'all'));
  });

  it('Shift+A and its dialog can be cancelled without changing anything', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('{Shift>}A{/Shift}');
    const dialog = await screen.findByRole('dialog', { name: 'Mark everything as read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it('a refresh keeps the selected id, even when a newer item arrives above it', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('j');
    expect(selected()).toBe('notification:n1');

    const newer = notification('n0', { createdAt: '2026-01-04T09:00:00.000Z' });
    api.fetchNotifications.mockResolvedValue([newer, N1, N2]);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(selected()).toBe('notification:n1');
  });

  it('an empty inbox shows the empty state with the keys', async () => {
    serve([], []);
    render(<Screen />);
    expect(await screen.findByText('Nothing is waiting for you')).toBeTruthy();
    expect(screen.getByText(/J and K move, Enter opens, E archives/)).toBeTruthy();
    expect(screen.queryAllByTestId('inbox-row')).toHaveLength(0);
  });

  it('keys do nothing while typing in a field', async () => {
    const user = userEvent.setup();
    render(<Screen extra={<input aria-label="Elsewhere" />} />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    await user.click(screen.getByLabelText('Elsewhere'));
    await user.keyboard('jje');
    expect(selected()).toBe('handoff:h1');
    expect(api.archiveNotifications).not.toHaveBeenCalled();
  });

  it('the shortcut help lists the inbox scope', async () => {
    const user = userEvent.setup();
    await ready();
    await user.keyboard('?');
    const help = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(within(help).getByRole('heading', { name: 'Inbox' })).toBeTruthy();
    expect(within(help).getByText('Next item')).toBeTruthy();
    expect(within(help).getByText('Mark all notifications read')).toBeTruthy();
  });

  it('filters by kind, and reads the closed handoffs only when asked', async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(rows().map((row) => row.getAttribute('data-key'))).toEqual([
      'notification:n1',
      'notification:n2',
    ]);
    await user.click(screen.getByRole('button', { name: 'Handoffs' }));
    expect(rows().map((row) => row.getAttribute('data-key'))).toEqual(['handoff:h1']);

    await user.click(screen.getByRole('checkbox', { name: 'Show closed' }));
    await waitFor(() =>
      expect(api.fetchInbox).toHaveBeenLastCalledWith('w', { includeClosed: true }),
    );
  });

  it('keeps the last answer and says so when an update fails', async () => {
    await ready();
    api.fetchInbox.mockRejectedValue(new Error('down'));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(
      await screen.findByText('The Inbox could not be updated. It shows the last answer.'),
    ).toBeTruthy();
    expect(rows()).toHaveLength(3);
  });

  it('is read-only offline: the actions do nothing and the screen says why', async () => {
    const user = userEvent.setup();
    await ready();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(screen.getByText(/You are offline/)).toBeTruthy();
    await user.keyboard('je');
    await user.keyboard('{Shift>}A{/Shift}');
    expect(api.archiveNotifications).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Mark everything as read?' })).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Mark all read' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
