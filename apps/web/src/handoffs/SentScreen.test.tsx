// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { handoff, ME, recipient } from '../inbox/testing.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';

const api = vi.hoisted(() => ({
  fetchSent: vi.fn(),
  undoSend: vi.fn(),
  nudgeHandoff: vi.fn(),
  closeFor: vi.fn(),
  cancelHandoff: vi.fn(),
}));
vi.mock('../inbox/api.ts', () => api);

const { SentScreen } = await import('./SentScreen.tsx');

const BOB = { id: 'bob', name: 'Bob Reader', handle: 'bob' };
const CAT = { id: 'cat', name: 'Cat Reader', handle: 'cat' };
const SHELL: ShellState = {
  workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role: 'member' },
  teams: [],
  teamsReady: true,
  team: null,
};

const released = handoff('h1', {
  title: 'Quarterly numbers',
  sender: ME,
  recipients: [recipient(BOB, { status: 'working', nudgeCount: 2 }), recipient(CAT)],
});
const unreleased = (secondsLeft = 47) =>
  handoff('h2', {
    title: 'Fresh one',
    sender: ME,
    releasedAt: null,
    releaseAt: new Date(Date.now() + secondsLeft * 1000).toISOString(),
    recipients: [recipient(BOB)],
  });

function show() {
  return render(
    <LocaleProvider locale="en">
      <ShellContext.Provider value={SHELL}>
        <SentScreen />
      </ShellContext.Provider>
    </LocaleProvider>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchSent.mockResolvedValue([released]);
  api.undoSend.mockResolvedValue({ id: 'h2' });
  api.nudgeHandoff.mockResolvedValue({ nudged: [], skipped: [] });
  api.closeFor.mockResolvedValue({ closed: ['bob'] });
  api.cancelHandoff.mockResolvedValue({ id: 'h1' });
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the Sent screen', () => {
  it('lists what I sent with each recipient, their status and their nudge count', async () => {
    show();
    const card = await screen.findByRole('article', { name: 'Quarterly numbers' });
    const table = within(card).getByRole('table', { name: 'Recipients' });
    expect(within(table).getByText('Bob Reader')).toBeTruthy();
    expect(within(table).getByText('Working')).toBeTruthy();
    expect(within(table).getByText('2')).toBeTruthy();
    expect(api.fetchSent).toHaveBeenCalledWith('w', { includeClosed: false });
  });

  it('Sent shows an unreleased handoff with the countdown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchSent.mockResolvedValue([unreleased(47)]);
    show();
    const undo = await screen.findByRole('button', { name: /Undo send \((46|47) s\)/ });
    expect(screen.getByText('Not delivered yet')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByRole('button', { name: /Undo send \((36|37) s\)/ })).toBeTruthy();
    expect(undo).toBeTruthy();
  });

  it('Undo takes it back and reads the list again', async () => {
    const user = userEvent.setup();
    api.fetchSent.mockResolvedValueOnce([unreleased(47)]).mockResolvedValue([]);
    show();
    await user.click(await screen.findByRole('button', { name: /Undo send/ }));
    expect(api.undoSend).toHaveBeenCalledWith('w', 'h2');
    await waitFor(() => expect(screen.queryByText('Fresh one')).toBeNull());
  });

  it('an unreleased handoff has no nudge or close yet', async () => {
    api.fetchSent.mockResolvedValue([unreleased()]);
    show();
    await screen.findByText('Fresh one');
    expect(screen.queryByRole('button', { name: /Nudge/ })).toBeNull();
  });

  it('nudges one person inline, and says when a nudge is too soon', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Nudge Bob Reader' }));
    expect(api.nudgeHandoff).toHaveBeenCalledWith('w', 'h1', 'bob');
    expect(await screen.findByText('Nudged Bob Reader.')).toBeTruthy();
    api.nudgeHandoff.mockRejectedValue(new ApiError(429, 'nudge_too_soon', 'too soon', 1500));
    await user.click(screen.getByRole('button', { name: 'Nudge Bob Reader' }));
    expect(await screen.findByText('You can nudge again in 25 minutes.')).toBeTruthy();
  });

  it('closes for one person after a confirmation', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Close for Cat Reader' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Close for Cat Reader?');
    await user.click(within(dialog).getByRole('button', { name: 'Close handoff' }));
    await waitFor(() => expect(api.closeFor).toHaveBeenCalledWith('w', 'h1', ['cat']));
  });

  it('cancels the handoff after a confirmation', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Cancel handoff' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel handoff' }));
    await waitFor(() => expect(api.cancelHandoff).toHaveBeenCalledWith('w', 'h1'));
  });

  it('says so when nothing was sent, and offers the closed ones', async () => {
    const user = userEvent.setup();
    api.fetchSent.mockResolvedValue([]);
    show();
    expect(await screen.findByText('You have not sent anything yet')).toBeTruthy();
    await user.click(screen.getByRole('checkbox', { name: 'Show closed' }));
    await waitFor(() =>
      expect(api.fetchSent).toHaveBeenLastCalledWith('w', { includeClosed: true }),
    );
  });

  it('offline: the actions are off', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    show();
    expect(await screen.findByRole('button', { name: 'Nudge Bob Reader' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel handoff' })).toBeDisabled();
  });
});
