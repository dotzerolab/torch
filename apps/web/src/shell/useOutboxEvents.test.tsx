// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { createDialog } from '../issues/create-store.ts';

const box = vi.hoisted(() => ({
  resume: vi.fn(async () => {}),
  listener: undefined as
    | undefined
    | ((
        write: unknown,
        error: { kind?: string; code: string; message: string },
        handled: boolean,
      ) => void),
  stop: vi.fn(),
  unsaved: 0,
  unsavedListener: undefined as undefined | (() => void),
  stopUnsaved: vi.fn(),
}));
vi.mock('../sync/outbox.ts', () => ({
  outbox: {
    resume: box.resume,
    subscribeDropped: (listener: typeof box.listener) => {
      box.listener = listener;
      return box.stop;
    },
    unsavedCount: () => box.unsaved,
    subscribeUnsaved: (listener: () => void) => {
      box.unsavedListener = listener;
      return box.stopUnsaved;
    },
  },
}));
const show = vi.hoisted(() => vi.fn());
vi.mock('../design/components/Toast.tsx', () => ({ useToast: () => ({ show }) }));

import { useOutboxEvents } from './useOutboxEvents.ts';

const wrapper = ({ children }: { children: ReactNode }) => (
  <LocaleProvider locale="en">{children}</LocaleProvider>
);

describe('useOutboxEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    box.unsaved = 0;
    box.unsavedListener = undefined;
  });

  it('sends what the last visit left behind when the page opens the workspace', () => {
    renderHook(() => useOutboxEvents('w1'), { wrapper });
    expect(box.resume).toHaveBeenCalledWith('w1');
  });

  it('tells the person about an unhandled dropped write, and stops listening on leave', () => {
    const { unmount } = renderHook(() => useOutboxEvents('w1'), { wrapper });
    box.listener?.({}, { code: 'network', message: 'dev text' }, true);
    expect(show).not.toHaveBeenCalled();
    box.listener?.({}, { code: 'network', message: 'dev text' }, false);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[0]).toMatchObject({ tone: 'error' });
    expect(show.mock.calls[0]?.[0].message).toMatch(/^A change was not saved: /);
    expect(show.mock.calls[0]?.[0].message).not.toContain('dev text');
    unmount();
    expect(box.stop).toHaveBeenCalled();
  });

  it('always tells the person about a write dropped because the team was lost, even when a screen waited on it', () => {
    renderHook(() => useOutboxEvents('w1'), { wrapper });
    // The screen of the team unmounts as the team leaves the list, so its own message never shows: the toast must.
    box.listener?.({}, { kind: 'lost-access', code: 'not_found', message: 'dev text' }, true);
    expect(show).toHaveBeenCalledTimes(1);
    box.listener?.({}, { kind: 'rejected', code: 'invalid', message: 'dev text' }, true);
    expect(show).toHaveBeenCalledTimes(1);
  });

  describe('a write refused because the person may not make it', () => {
    // What the outbox hands over: a `WriteDropped`, an `ApiError` that says why it was dropped.
    const forbidden = Object.assign(new ApiError(403, 'forbidden', 'dev text'), {
      kind: 'lost-access',
    });
    const italian = ({ children }: { children: ReactNode }) => (
      <LocaleProvider locale="it">{children}</LocaleProvider>
    );
    const issueEdit = { path: '/api/w/w1/issues/i1', meta: undefined };

    it('a dropped issue edit shows "You can edit only the issues you created." and no "Edit again"', () => {
      renderHook(() => useOutboxEvents('w1'), { wrapper });

      box.listener?.(issueEdit, forbidden, false);

      expect(show).toHaveBeenCalledTimes(1);
      const toast = show.mock.calls[0]?.[0];
      expect(toast).toMatchObject({ tone: 'error' });
      expect(toast.message).toBe(
        'A change was not saved: You can edit only the issues you created.',
      );
      expect(toast.message).not.toContain('dev text');
      // "Edit again" stays for a refused create only.
      expect(toast.actionLabel).toBeUndefined();
    });

    it('says it in Italian too', () => {
      renderHook(() => useOutboxEvents('w1'), { wrapper: italian });

      box.listener?.(issueEdit, forbidden, false);

      expect(show.mock.calls[0]?.[0].message).toContain(
        'Puoi modificare solo le issue che hai creato.',
      );
      expect(show.mock.calls[0]?.[0].actionLabel).toBeUndefined();
    });

    it('is told even when a screen waited on the write, as every drop for a missing right is', () => {
      renderHook(() => useOutboxEvents('w1'), { wrapper });

      box.listener?.(issueEdit, forbidden, true);

      expect(show).toHaveBeenCalledTimes(1);
    });

    it.each([
      '/api/w/w1/documents/d1',
      '/api/w/w1/issues/i1/comments',
      '/api/w/w1/issues/i1/attachments',
    ])('a refused write to %s does not talk about issues the person created', (path) => {
      renderHook(() => useOutboxEvents('w1'), { wrapper });

      box.listener?.({ path, meta: undefined }, forbidden, false);

      expect(show.mock.calls[0]?.[0].message).toBe(
        'A change was not saved: You are not allowed to make this change.',
      );
    });
  });

  describe('a refused create', () => {
    const draft = { teamId: 't1', title: 'Offline A', priority: 2 };
    const create = {
      workspaceId: 'w1',
      method: 'POST',
      path: '/api/w/w1/issues',
      idempotencyKey: 'k1',
      meta: { kind: 'issue.create', teamId: 't1', draft },
    };

    it('is told with the title and the reason, even when a screen waited on it, and "Edit again" reopens the draft', () => {
      renderHook(() => useOutboxEvents('w1'), { wrapper });

      box.listener?.(create, { kind: 'rejected', code: 'invalid_reference', message: 'x' }, true);

      expect(show).toHaveBeenCalledTimes(1);
      const toast = show.mock.calls[0]?.[0];
      expect(toast).toMatchObject({ tone: 'error', actionLabel: 'Edit again' });
      expect(toast.message).toContain('Offline A');
      toast.onAction();
      expect(createDialog.get()?.defaults).toEqual({
        title: 'Offline A',
        priority: 2,
        teamId: 't1',
      });
      createDialog.close();
    });

    it('a create lost with its team is told without "Edit again": there is no team to edit it in', () => {
      renderHook(() => useOutboxEvents('w1'), { wrapper });

      box.listener?.(create, { kind: 'lost-access', code: 'not_found', message: 'x' }, false);

      expect(show).toHaveBeenCalledTimes(1);
      expect(show.mock.calls[0]?.[0].actionLabel).toBeUndefined();
    });
  });

  describe('leaving the page while a write is still being saved', () => {
    /** The calls the hook made to add or remove a `beforeunload` listener. */
    function spyOnWindow() {
      const added: EventListenerOrEventListenerObject[] = [];
      const removed: EventListenerOrEventListenerObject[] = [];
      const add = window.addEventListener.bind(window);
      const remove = window.removeEventListener.bind(window);
      vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
        if (type === 'beforeunload') added.push(listener);
        add(type, listener, options);
      });
      vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, options) => {
        if (type === 'beforeunload') removed.push(listener);
        remove(type, listener, options);
      });
      return { added, removed };
    }
    const setUnsaved = (count: number) => {
      box.unsaved = count;
      box.unsavedListener?.();
    };
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event;
    };
    afterEach(() => vi.restoreAllMocks());

    it('asks the browser to confirm leaving while a write is still being saved', () => {
      renderHook(() => useOutboxEvents('w1'), { wrapper });
      setUnsaved(2);
      expect(leave().defaultPrevented).toBe(true);
    });

    it('lets the page go when every write is saved', () => {
      renderHook(() => useOutboxEvents('w1'), { wrapper });
      setUnsaved(2);
      setUnsaved(0);
      expect(leave().defaultPrevented).toBe(false);
    });

    it('registers no beforeunload listener while every write is saved', () => {
      const { added, removed } = spyOnWindow();
      renderHook(() => useOutboxEvents('w1'), { wrapper });
      expect(added).toHaveLength(0);

      setUnsaved(2);
      expect(added).toHaveLength(1);
      setUnsaved(3);
      expect(added).toHaveLength(1);
      setUnsaved(0);
      expect(removed).toEqual(added);
    });

    it('registers the listener at once when a write is already being saved as the page mounts', () => {
      box.unsaved = 1;
      const { added } = spyOnWindow();
      renderHook(() => useOutboxEvents('w1'), { wrapper });
      expect(added).toHaveLength(1);
    });

    it('removes the listener when the page component unmounts with a save running', () => {
      const { added, removed } = spyOnWindow();
      const { unmount } = renderHook(() => useOutboxEvents('w1'), { wrapper });
      setUnsaved(2);
      unmount();
      expect(removed).toEqual(added);
      expect(box.stopUnsaved).toHaveBeenCalled();
    });
  });
});
