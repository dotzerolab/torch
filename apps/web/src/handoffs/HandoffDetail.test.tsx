// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { handoff, ME, notification, OTHER, recipient } from '../inbox/testing.ts';
import type { HandoffDto } from '../inbox/types.ts';

const api = vi.hoisted(() => ({
  takeHandoff: vi.fn(),
  fetchHandoff: vi.fn(),
  fetchThread: vi.fn(),
  setStatus: vi.fn(),
  nudgeHandoff: vi.fn(),
  closeFor: vi.fn(),
  cancelHandoff: vi.fn(),
  undoSend: vi.fn(),
  fetchNotifications: vi.fn(),
  markRead: vi.fn(),
}));
vi.mock('../inbox/api.ts', () => api);

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { HandoffDetail } = await import('./HandoffDetail.tsx');
const { onInboxChanged } = await import('../inbox/refresh.ts');

const BOB = { id: 'bob', name: 'Bob Reader', handle: 'bob' };
const CAT = { id: 'cat', name: 'Cat Reader', handle: 'cat' };

const received = (extra: Partial<HandoffDto> = {}) => handoff('h1', extra);
/** The handoff as its sender reads it: every recipient's row in full. */
const sent = (extra: Partial<HandoffDto> = {}) =>
  handoff('h1', {
    sender: ME,
    recipients: [
      recipient(BOB, { status: 'working', nudgeCount: 2 }),
      recipient(CAT, { status: 'new', nudgeCount: 0 }),
    ],
    ...extra,
  });

/** The handoff the server answers with, whether it is the take or a later read. */
function serve(handoffDto: HandoffDto) {
  api.takeHandoff.mockResolvedValue(handoffDto);
  api.fetchHandoff.mockResolvedValue(handoffDto);
}

function show(memberId = 'me') {
  return render(
    <LocaleProvider locale="en">
      <ToastProvider>
        <HandoffDetail workspaceId="w" memberId={memberId} handoffId="h1" />
      </ToastProvider>
    </LocaleProvider>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  nav.navigate.mockReset();
  serve(received());
  api.fetchThread.mockResolvedValue([received()]);
  api.fetchNotifications.mockResolvedValue([]);
  api.markRead.mockResolvedValue(0);
  api.setStatus.mockResolvedValue(recipient(ME, { status: 'working' }));
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('replying', () => {
  it('a recipient can reply: the composer opens on this handoff', async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    await user.click(screen.getByRole('button', { name: 'Reply' }));
    expect(nav.navigate).toHaveBeenCalledWith('/inbox/new?replyTo=h1');
  });

  it('the sender has no Reply on their own handoff', async () => {
    serve(sent());
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
  });
});

describe('opening a received handoff', () => {
  it('takes the handoff once, however often it is read again', async () => {
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    expect(api.takeHandoff).toHaveBeenCalledTimes(1);
    expect(api.takeHandoff).toHaveBeenCalledWith('w', 'h1');

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(api.fetchHandoff).toHaveBeenCalled());
    expect(api.takeHandoff).toHaveBeenCalledTimes(1);
  });

  it('reads its "received" notification, and only that one, then tells the Inbox', async () => {
    api.fetchNotifications.mockResolvedValue([
      notification('n1', {
        kind: 'handoff_received',
        handoff: { id: 'h1', number: 1, title: 'x' },
      }),
      notification('n2', {
        kind: 'handoff_received',
        handoff: { id: 'other', number: 2, title: 'y' },
      }),
      notification('n3', { kind: 'handoff_nudged', handoff: { id: 'h1', number: 1, title: 'x' } }),
    ]);
    const changed = vi.fn();
    const stop = onInboxChanged(changed);
    show();
    await waitFor(() => expect(api.markRead).toHaveBeenCalledWith('w', ['n1']));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(api.fetchNotifications).toHaveBeenCalledWith('w', { unreadOnly: true });
    stop();
  });

  it('shows who sent it, the message and the files', async () => {
    serve(
      received({
        message: 'Please look at this first',
        project: 'launch',
        attachments: [
          {
            id: 'f1',
            path: 'notes/outline.txt',
            size: 2048,
            contentType: 'application/octet-stream',
          },
        ],
      }),
    );
    show();
    expect(await screen.findByText('Ann Sender')).toBeTruthy();
    expect(screen.getByText('Please look at this first')).toBeTruthy();
    expect(screen.getByText('notes/outline.txt')).toBeTruthy();
    expect(screen.getByText('launch')).toBeTruthy();
  });

  it('renders the body as Markdown and never as HTML', async () => {
    serve(received({ body: 'A **bold** word <script>window.hacked = 1</script><b>raw</b>' }));
    const { container } = show();
    await screen.findByText('bold');
    expect(container.querySelector('.md strong')?.textContent).toBe('bold');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('a null issue shows no link and no hint; a linked one shows its identifier', async () => {
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    expect(screen.queryByRole('link', { name: /ENG-/ })).toBeNull();
    expect(screen.queryByText(/issue/i)).toBeNull();
    cleanup();

    serve(received({ issue: { id: 'i', identifier: 'ENG-5', title: 'Fix the thing' } }));
    show();
    const link = await screen.findByRole('link', { name: /ENG-5/ });
    expect(link.getAttribute('href')).toBe('/issues/ENG-5');
  });

  it('shows the thread only when the API returned more than this handoff, and only what it returned', async () => {
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    expect(screen.queryByRole('region', { name: 'Thread' })).toBeNull();
    cleanup();

    api.fetchThread.mockResolvedValue([handoff('h0', { title: 'First ask' }), received()]);
    show();
    const thread = await screen.findByRole('region', { name: 'Thread' });
    expect(within(thread).getByText('First ask')).toBeTruthy();
    expect(within(thread).getAllByRole('listitem')).toHaveLength(2);
    expect(within(thread).getByText('Handoff h1').closest('li')?.getAttribute('aria-current')).toBe(
      'true',
    );
  });

  it('Escape goes back to the Inbox', async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    await user.keyboard('{Escape}');
    expect(nav.navigate).toHaveBeenCalledWith('/inbox');
  });

  it('says so when the handoff is gone, with a way back', async () => {
    api.takeHandoff.mockRejectedValue(new ApiError(404, 'not_found', 'No.'));
    show();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('no longer exists');
    expect(screen.getByRole('button', { name: 'Back to the Inbox' })).toBeTruthy();
  });
});

describe('the status of a received handoff', () => {
  it('offers the forward moves, and sets the one chosen', async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(api.setStatus).toHaveBeenCalledWith('w', 'h1', 'done'));
  });

  it('done shows Reopen, and Reopen goes to working', async () => {
    const user = userEvent.setup();
    serve(received({ recipients: [recipient(ME, { status: 'done' })] }));
    show();
    expect(await screen.findByRole('button', { name: 'Reopen' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Mark done' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reopen' }));
    await waitFor(() => expect(api.setStatus).toHaveBeenCalledWith('w', 'h1', 'working'));
  });

  it('refuses nothing silently: an action that fails says why', async () => {
    const user = userEvent.setup();
    api.setStatus.mockRejectedValue(new ApiError(409, 'invalid_transition', 'x'));
    show();
    await user.click(await screen.findByRole('button', { name: 'Mark done' }));
    expect(await screen.findByText(/cannot go back/i)).toBeTruthy();
  });

  it('is off while offline, with the reason on screen', async () => {
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(screen.getByText(/Handoff actions need a connection/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Mark done' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe('the sender of a handoff', () => {
  beforeEach(() => {
    serve(sent());
  });

  it('sees every recipient with status and nudge count, and no status control of their own', async () => {
    show();
    const table = await screen.findByRole('table', { name: 'Recipients' });
    const bob = within(table).getByText('Bob Reader').closest('tr') as HTMLElement;
    expect(within(bob).getByText('Working')).toBeTruthy();
    expect(within(bob).getByText('2')).toBeTruthy();
    expect(within(table).getByText('Cat Reader').closest('tr')?.textContent).toContain('New');
    expect(screen.queryByRole('button', { name: 'Mark done' })).toBeNull();
  });

  it('a nudge inside the hour shows the retry time from the 429', async () => {
    const user = userEvent.setup();
    api.nudgeHandoff.mockRejectedValue(
      Object.assign(new ApiError(429, 'nudge_too_soon', 'Too soon.'), { retryAfterSeconds: 1500 }),
    );
    show();
    await user.click(await screen.findByRole('button', { name: 'Nudge Bob Reader' }));
    expect(api.nudgeHandoff).toHaveBeenCalledWith('w', 'h1', 'bob');
    expect(await screen.findByText('You can nudge again in 25 minutes.')).toBeTruthy();
  });

  it('a nudge that goes through says so', async () => {
    const user = userEvent.setup();
    api.nudgeHandoff.mockResolvedValue({
      nudged: [{ recipientId: 'cat', nudgeCount: 1, nextAllowedAt: 'x' }],
      skipped: [],
    });
    show();
    await user.click(await screen.findByRole('button', { name: 'Nudge Cat Reader' }));
    expect(await screen.findByText('Nudged Cat Reader.')).toBeTruthy();
  });

  it('Close for asks first and says what it does, then closes for that person', async () => {
    const user = userEvent.setup();
    api.closeFor.mockResolvedValue({ closed: ['bob'] });
    show();
    await user.click(await screen.findByRole('button', { name: 'Close for Bob Reader' }));
    const dialog = await screen.findByRole('dialog', { name: 'Close for Bob Reader?' });
    expect(within(dialog).getByText(/disappears from their inbox/)).toBeTruthy();
    expect(within(dialog).getByText(/no notification/)).toBeTruthy();
    expect(api.closeFor).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Close handoff' }));
    await waitFor(() => expect(api.closeFor).toHaveBeenCalledWith('w', 'h1', ['bob']));
  });

  it('Cancel asks first and says what it does, then cancels and goes back', async () => {
    const user = userEvent.setup();
    api.cancelHandoff.mockResolvedValue({ id: 'h1' });
    show();
    await user.click(await screen.findByRole('button', { name: 'Cancel handoff' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel this handoff?' });
    expect(within(dialog).getByText(/disappears from every inbox/)).toBeTruthy();
    expect(api.cancelHandoff).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Keep handoff' }));
    expect(api.cancelHandoff).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Cancel handoff' }));
    const again = await screen.findByRole('dialog', { name: 'Cancel this handoff?' });
    await user.click(within(again).getByRole('button', { name: 'Cancel handoff' }));
    await waitFor(() => expect(api.cancelHandoff).toHaveBeenCalledWith('w', 'h1'));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/inbox'));
  });

  it('Undo shows a countdown and disappears at release', async () => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
    });
    vi.setSystemTime(new Date('2026-01-01T10:00:00.000Z'));
    const pending = sent({ releasedAt: null, releaseAt: '2026-01-01T10:00:30.000Z' });
    serve(pending);
    show();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('button', { name: 'Undo send (30 s)' })).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getByRole('button', { name: 'Undo send (20 s)' })).toBeTruthy();

    api.fetchHandoff.mockResolvedValue(sent({ releasedAt: '2026-01-01T10:00:30.000Z' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
    });
    expect(screen.queryByRole('button', { name: /Undo send/ })).toBeNull();
    // Before release nothing can be nudged; after it, it can.
    expect(screen.getByRole('button', { name: 'Nudge Bob Reader' })).toBeTruthy();
  });

  it('Undo withdraws the send and goes back', async () => {
    const user = userEvent.setup();
    const pending = sent({
      releasedAt: null,
      releaseAt: new Date(Date.now() + 40_000).toISOString(),
    });
    serve(pending);
    api.undoSend.mockResolvedValue({ id: 'h1' });
    show();
    expect(screen.queryByRole('button', { name: 'Nudge Bob Reader' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: /Undo send/ }));
    await waitFor(() => expect(api.undoSend).toHaveBeenCalledWith('w', 'h1'));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/inbox'));
  });

  it('a canceled handoff shows it and offers no action', async () => {
    serve(sent({ canceledAt: '2026-01-01T11:00:00.000Z' }));
    show();
    expect(await screen.findByText('This handoff was canceled.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel handoff' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Nudge Bob Reader' })).toBeNull();
  });

  it('does not nudge or close for a recipient who is done or already closed', async () => {
    serve(
      sent({
        recipients: [
          recipient(BOB, { status: 'done' }),
          recipient(CAT, { status: 'working', closedBySender: true }),
        ],
      }),
    );
    show();
    await screen.findByRole('table', { name: 'Recipients' });
    expect(screen.queryByRole('button', { name: 'Nudge Bob Reader' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close for Cat Reader' })).toBeNull();
    expect(screen.getByText('Closed by you')).toBeTruthy();
  });
});

describe('a handoff I only received (not sender)', () => {
  it('shows the other recipients by name only, with no status', async () => {
    serve(
      received({
        sender: OTHER,
        recipients: [
          recipient(ME, { status: 'new' }),
          recipient(BOB, {
            status: null,
            statusChangedAt: null,
            closedBySender: null,
            nudgeCount: null,
            lastNudgedAt: null,
            unreachable: null,
          }),
        ],
      }),
    );
    show();
    await screen.findByRole('heading', { name: 'Handoff h1' });
    expect(screen.getByText('Bob Reader')).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Recipients' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Nudge/ })).toBeNull();
  });
});
