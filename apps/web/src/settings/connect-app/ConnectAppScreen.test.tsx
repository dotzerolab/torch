// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../design/components/Toast.tsx';
import { LocaleProvider } from '../../design/locale.tsx';
import { token, workspace } from '../../test/mcp-access.ts';

const api = vi.hoisted(() => ({
  fetchMcpStatus: vi.fn(),
  fetchMcpAccess: vi.fn(),
  fetchMcpCalls: vi.fn(),
  createPersonalToken: vi.fn(),
  revokePersonalToken: vi.fn(),
  revokeMcpConnection: vi.fn(),
}));
vi.mock('./api.ts', () => api);

const { ConnectAppScreen } = await import('./ConnectAppScreen.tsx');

const URL_OF_THE_CONNECTOR = 'https://tracker.example.test/mcp';
const status = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  oauth: true,
  url: URL_OF_THE_CONNECTOR,
  offeredScopes: ['read', 'write', 'handoffs'],
  ...over,
});

function show(locale: 'en' | 'it' = 'en') {
  return render(
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <ConnectAppScreen workspace={workspace('member')} />
      </ToastProvider>
    </LocaleProvider>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchMcpStatus.mockResolvedValue(status());
  api.fetchMcpAccess.mockResolvedValue({ tokens: [], connections: [] });
  api.fetchMcpCalls.mockResolvedValue({ items: [], nextCursor: null });
});
afterEach(() => cleanup());

describe('the Connect an app page', () => {
  it('shows the URL from the status route and copies it', async () => {
    const user = userEvent.setup();
    show();
    const field = await screen.findByRole('textbox', { name: 'Address of the connector' });
    expect(field).toHaveValue(URL_OF_THE_CONNECTOR);
    expect(field).toHaveAttribute('readonly');
    expect(api.fetchMcpStatus).toHaveBeenCalledWith('w1');

    await user.click(screen.getByRole('button', { name: 'Copy address' }));
    expect(await navigator.clipboard.readText()).toBe(URL_OF_THE_CONNECTOR);
    expect(await screen.findByText('Copied')).toBeVisible();
    expect(screen.getByText(/acts as you, with the permissions you have/)).toBeVisible();
  });

  it('keeps the address selectable and says so when copying is refused', async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole('textbox', { name: 'Address of the connector' });
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy address' }));
    expect(await screen.findByText(/Could not copy/)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Address of the connector' })).toHaveValue(
      URL_OF_THE_CONNECTOR,
    );
  });

  it('lists the generic client first and shows the steps of the chosen one', async () => {
    const user = userEvent.setup();
    show();
    const picker = await screen.findByRole('combobox', { name: 'Your app' });
    const options = within(picker)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(options[0]).toBe('Any other app');
    expect(options.length).toBeGreaterThan(2);
    const steps = screen.getByRole('list', { name: 'Steps' });
    expect(within(steps).getAllByRole('listitem').length).toBeGreaterThanOrEqual(3);

    await user.selectOptions(picker, 'claudeCode');
    expect(screen.getByRole('list', { name: 'Steps' })).toHaveTextContent(/\/mcp/);
    expect(
      screen.getByText(`--transport http tracker ${URL_OF_THE_CONNECTOR}`, { exact: false }),
    ).toBeVisible();
  });

  it('shows one line and nothing else when the operator turned it off', async () => {
    api.fetchMcpStatus.mockResolvedValue(status({ enabled: false, oauth: false, url: '' }));
    show();
    expect(await screen.findByText('Your administrator turned this off.')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(api.fetchMcpAccess).not.toHaveBeenCalled();
    expect(api.fetchMcpCalls).not.toHaveBeenCalled();
  });

  it('offers only personal tokens, with the operator note, when sign-in from an app is off', async () => {
    api.fetchMcpStatus.mockResolvedValue(status({ oauth: false }));
    show();
    expect(await screen.findByText(/Signing in from an app is not set up/)).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Your app' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'How to connect' })).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Personal tokens' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create token' })).toBeVisible();
    // The address is still needed to use a token.
    expect(screen.getByRole('textbox', { name: 'Address of the connector' })).toHaveValue(
      URL_OF_THE_CONNECTOR,
    );
  });

  it('lists the personal tokens of the person and reads them again after a revoke', async () => {
    const user = userEvent.setup();
    api.fetchMcpAccess
      .mockResolvedValueOnce({ tokens: [token()], connections: [] })
      .mockResolvedValue({
        tokens: [token({ revokedAt: '2026-12-22T10:00:00.000Z' })],
        connections: [],
      });
    api.revokePersonalToken.mockResolvedValue(undefined);
    show();
    await user.click(await screen.findByRole('button', { name: 'Revoke Release script' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke token' }),
    );
    await waitFor(() => expect(screen.getByText(/Revoked Dec 22, 2026/)).toBeVisible());
    expect(screen.queryByRole('button', { name: 'Revoke Release script' })).toBeNull();
    expect(api.fetchMcpAccess).toHaveBeenCalledWith('w1');
  });

  it('says so when the status cannot be read', async () => {
    api.fetchMcpStatus.mockRejectedValue(new Error('down'));
    show();
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('renders in Italian', async () => {
    show('it');
    expect(await screen.findByRole('heading', { name: "Collega un'app" })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Indirizzo del connettore' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copia indirizzo' })).toBeVisible();
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  });
});
