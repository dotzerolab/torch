// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Brand } from '@torch/shared/brand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VerifyPage } from './VerifyPage.tsx';

const apiFetch = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());
const leaveTo = vi.hoisted(() => vi.fn());

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  apiFetch,
}));
vi.mock('../navigation.ts', () => ({ navigate, leaveTo }));

const brand: Brand = {
  productName: 'Acme Tasks',
  logoLight: '/l.svg',
  logoDark: '/d.svg',
  favicon: '/f.svg',
  accentColor: '#336699',
  emailSenderName: 'Acme',
  emailSenderAddress: 'no-reply@acme.example',
};
const TOKEN = 'abcDEF123_-abcDEF123_-abcDEF123_-abcDEF123_-';
const NEXT = '/oauth/authorize/continue/AbCdEfGhIjKlMnOpQrStUv';

async function signInFrom(hash: string) {
  window.history.replaceState({}, '', `/auth/verify${hash}`);
  apiFetch.mockImplementation(async (path: string) =>
    path === '/api/auth/preview' ? { email: 'person@example.test' } : { workspaces: [] },
  );
  render(<VerifyPage brand={brand} locale="en" />);
  fireEvent.click(await screen.findByTestId('verify-continue'));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/auth/verify', expect.anything()));
}

beforeEach(() => {
  apiFetch.mockReset();
  navigate.mockReset();
  leaveTo.mockReset();
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('VerifyPage', () => {
  it('goes to next after a successful sign-in when it matches the continuation pattern', async () => {
    await signInFrom(`#token=${TOKEN}&next=${encodeURIComponent(NEXT)}`);
    await waitFor(() => expect(leaveTo).toHaveBeenCalledWith(NEXT));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('goes home when there is no next', async () => {
    await signInFrom(`#token=${TOKEN}`);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }));
    expect(leaveTo).not.toHaveBeenCalled();
  });

  it('goes home, and never off the site, when next is anything else', async () => {
    for (const next of [
      '//evil.test',
      'https://evil.test/',
      '/oauth/authorize/continue/../../x',
      '/login',
    ]) {
      navigate.mockReset();
      leaveTo.mockReset();
      await signInFrom(`#token=${TOKEN}&next=${encodeURIComponent(next)}`);
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/', { replace: true }));
      expect(leaveTo, next).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('removes both parameters from the address bar at once', async () => {
    window.history.replaceState(
      {},
      '',
      `/auth/verify#token=${TOKEN}&next=${encodeURIComponent(NEXT)}`,
    );
    apiFetch.mockResolvedValue({ email: 'person@example.test' });
    render(<VerifyPage brand={brand} locale="en" />);
    await screen.findByTestId('verify-continue');
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain('next');
  });

  it('a link that fails does not go anywhere', async () => {
    window.history.replaceState(
      {},
      '',
      `/auth/verify#token=${TOKEN}&next=${encodeURIComponent(NEXT)}`,
    );
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/auth/preview') return { email: 'person@example.test' };
      const { ApiError } = await import('../api.ts');
      throw new ApiError(400, 'invalid_or_expired', 'no');
    });
    render(<VerifyPage brand={brand} locale="en" />);
    fireEvent.click(await screen.findByTestId('verify-continue'));
    await screen.findByTestId('verify-error');
    expect(leaveTo).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalledWith('/', { replace: true });
  });
});
