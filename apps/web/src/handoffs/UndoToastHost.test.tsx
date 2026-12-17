// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';

const api = vi.hoisted(() => ({ undoSend: vi.fn() }));
vi.mock('../inbox/api.ts', () => api);

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { UndoToastHost } = await import('./UndoToastHost.tsx');
const { addPending, clearPending, pendingSends } = await import('./pending.ts');
const { loadDraft } = await import('./draft.ts');

const DRAFT = { title: 'Look', body: 'Text', message: '', project: '', recipientIds: ['ann'] };

function pend(count = 2, windowMs = 60_000) {
  act(() => {
    addPending({ workspaceId: 'w', handoffId: 'h1', count, windowMs, draft: DRAFT });
  });
}

function show() {
  return render(
    <LocaleProvider locale="en">
      <UndoToastHost workspaceId="w" />
    </LocaleProvider>,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api.undoSend.mockReset().mockResolvedValue({ id: 'h1' });
  nav.navigate.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  clearPending();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the undo toast', () => {
  it('says how many people and counts down the window', () => {
    show();
    pend(2);
    expect(screen.getByRole('status')).toHaveTextContent('Sent to 2 people.');
    expect(screen.getByRole('button', { name: 'Undo send (60 s)' })).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(14_000);
    });
    expect(screen.getByRole('button', { name: /Undo send \((45|46) s\)/ })).toBeTruthy();
  });

  it('uses the singular for one person', () => {
    show();
    pend(1);
    expect(screen.getByRole('status')).toHaveTextContent('Sent to 1 person.');
  });

  it('Undo within the window restores the draft and opens the composer', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show();
    pend();
    await user.click(screen.getByRole('button', { name: /Undo send/ }));
    await waitFor(() => expect(api.undoSend).toHaveBeenCalledWith('w', 'h1'));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/inbox/new'));
    expect(loadDraft('w')).toEqual(DRAFT);
    expect(pendingSends()).toHaveLength(0);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('the toast disappears at release', () => {
    show();
    pend(2, 60_000);
    act(() => {
      vi.advanceTimersByTime(59_000);
    });
    expect(screen.getByRole('status')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(pendingSends()).toHaveLength(0);
  });

  it('a refused Undo (the window just closed) says so and keeps nothing', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    api.undoSend.mockRejectedValue(new ApiError(409, 'already_released', 'late'));
    show();
    pend();
    await user.click(screen.getByRole('button', { name: /Undo send/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/undo window is over/i);
    expect(nav.navigate).not.toHaveBeenCalled();
    expect(loadDraft('w')).toBeNull();
  });

  it('shows only the sends of its own workspace', () => {
    show();
    act(() => {
      addPending({
        workspaceId: 'other',
        handoffId: 'h2',
        count: 1,
        windowMs: 60_000,
        draft: DRAFT,
      });
    });
    expect(screen.queryByRole('status')).toBeNull();
  });
});
