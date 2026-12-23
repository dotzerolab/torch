// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from './LoginPage.tsx';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  apiFetch,
}));

const NEXT = '/oauth/authorize/continue/AbCdEfGhIjKlMnOpQrStUv';

async function submitFrom(search: string) {
  window.history.replaceState({}, '', `/login${search}`);
  render(<LoginPage locale="en" />);
  fireEvent.change(screen.getByTestId('login-email'), { target: { value: 'person@example.test' } });
  fireEvent.click(screen.getByTestId('login-submit'));
  await waitFor(() => expect(apiFetch).toHaveBeenCalled());
  return JSON.parse(apiFetch.mock.calls[0]?.[1]?.body as string) as Record<string, unknown>;
}

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ status: 'sent' });
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('LoginPage', () => {
  it('forwards ?next= when it is the continuation of an authorization request', async () => {
    const body = await submitFrom(`?next=${encodeURIComponent(NEXT)}`);
    expect(body).toMatchObject({ email: 'person@example.test', next: NEXT });
  });

  it('sends no next without one, or with an address that is not a continuation', async () => {
    for (const search of ['', '?next=//evil.test', '?next=https://evil.test/', '?next=/login']) {
      apiFetch.mockClear();
      const body = await submitFrom(search);
      expect(body, search).not.toHaveProperty('next');
      cleanup();
    }
  });
});
