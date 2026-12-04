// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';

let waiting = 3;
let blocked = false;
const heard = new Set<() => void>();
const heardSignIn = new Set<() => void>();
vi.mock('../sync/outbox.ts', () => ({
  pendingCount: () => waiting,
  subscribePending: (listener: () => void) => {
    heard.add(listener);
    return () => heard.delete(listener);
  },
  needsSignIn: () => blocked,
  subscribeNeedsSignIn: (listener: () => void) => {
    heardSignIn.add(listener);
    return () => heardSignIn.delete(listener);
  },
}));

import { OfflineBanner } from './OfflineBanner.tsx';

const setOnline = (online: boolean) =>
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online });

afterEach(() => {
  setOnline(true);
  waiting = 3;
  blocked = false;
});

describe('OfflineBanner', () => {
  it('says "Offline, 3 waiting" in English and Italian', () => {
    setOnline(false);
    const { rerender } = render(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Offline, 3 waiting');
    rerender(
      <LocaleProvider locale="it">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Offline, 3 in attesa');
  });

  it('shows the waiting writes while online, and nothing when the queue is empty', () => {
    const { container, rerender } = render(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('3 waiting to send');
    waiting = 0;
    rerender(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows "1 waiting" when the one waiting write was queued by another tab', () => {
    waiting = 0;
    const { container } = render(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(container).toBeEmptyDOMElement();
    // The outbox counts the device, not this tab: the other tab's write arrives as a change of the count.
    waiting = 1;
    act(() => {
      for (const listener of [...heard]) listener();
    });
    expect(screen.getByRole('status')).toHaveTextContent('1 waiting to send');
  });

  it('says how many changes wait for the person to sign in, with a link to /login, in English and Italian', () => {
    blocked = true;
    const { rerender } = render(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('3 changes wait for you to sign in');
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    waiting = 1;
    rerender(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('1 change waits for you to sign in');
    rerender(
      <LocaleProvider locale="it">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('1 modifica attende il tuo accesso');
    expect(screen.getByRole('link', { name: 'Accedi' })).toHaveAttribute('href', '/login');
    waiting = 3;
    rerender(
      <LocaleProvider locale="it">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('3 modifiche attendono il tuo accesso');
  });

  it('keeps the normal text, and no link, while no sign-in is needed', () => {
    render(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('3 waiting to send');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('follows the outbox: the sign-in text appears when a write is answered 401, and goes after `resume`', () => {
    render(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('3 waiting to send');
    blocked = true;
    act(() => {
      for (const listener of [...heardSignIn]) listener();
    });
    expect(screen.getByRole('status')).toHaveTextContent('3 changes wait for you to sign in');
    blocked = false;
    act(() => {
      for (const listener of [...heardSignIn]) listener();
    });
    expect(screen.getByRole('status')).toHaveTextContent('3 waiting to send');
  });

  it('shows the sign-in text also when the browser reports no connection', () => {
    setOnline(false);
    blocked = true;
    render(
      <LocaleProvider locale="en">
        <OfflineBanner workspaceId="w" />
      </LocaleProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('3 changes wait for you to sign in');
  });
});
