// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../design/components/Toast.tsx';
import { LocaleProvider } from '../../design/locale.tsx';
import { call, grant, token, workspace } from '../../test/mcp-access.ts';

const api = vi.hoisted(() => ({
  fetchMcpStatus: vi.fn(),
  fetchMcpAccess: vi.fn(),
  fetchMcpCalls: vi.fn(),
  createPersonalToken: vi.fn(),
  revokePersonalToken: vi.fn(),
  revokeMcpConnection: vi.fn(),
}));
vi.mock('./api.ts', () => api);
const admin = vi.hoisted(() => ({ adminApi: { members: vi.fn() } }));
vi.mock('../admin-api.ts', () => admin);

const { ConnectAppScreen } = await import('./ConnectAppScreen.tsx');

const URL_OF_THE_CONNECTOR = 'https://tracker.example.test/mcp';
const status = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  oauth: true,
  url: URL_OF_THE_CONNECTOR,
  offeredScopes: ['read', 'write', 'handoffs'],
  ...over,
});

function show(locale: 'en' | 'it' = 'en', role: 'owner' | 'admin' | 'member' | 'guest' = 'member') {
  return render(
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <ConnectAppScreen workspace={workspace(role)} />
      </ToastProvider>
    </LocaleProvider>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchMcpStatus.mockResolvedValue(status());
  api.fetchMcpAccess.mockResolvedValue({ tokens: [], connections: [] });
  api.fetchMcpCalls.mockResolvedValue({ items: [], nextCursor: null });
  admin.adminApi.members.mockReset().mockResolvedValue({ members: [] });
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
    expect(await screen.findByRole('textbox', { name: 'Indirizzo del connettore' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copia indirizzo' })).toBeVisible();
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  });

  it('shows the connections and the calls of the person', async () => {
    api.fetchMcpAccess.mockResolvedValue({ tokens: [], connections: [grant()] });
    api.fetchMcpCalls.mockResolvedValue({ items: [call()], nextCursor: null });
    show();
    expect(await screen.findByRole('heading', { name: 'Connected apps' })).toBeVisible();
    expect(within(screen.getByTestId('connections')).getByText('Example client')).toBeVisible();
    expect(await within(screen.getByTestId('calls')).findByText('issue_search')).toBeVisible();
  });

  it('hides the connections when signing in from an app is off and there are none', async () => {
    api.fetchMcpStatus.mockResolvedValue(status({ oauth: false }));
    show();
    await screen.findByRole('heading', { name: 'Personal tokens' });
    expect(screen.queryByRole('heading', { name: 'Connected apps' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Recent calls' })).toBeVisible();
  });
});

describe('the member picker', () => {
  const members = {
    members: [
      { id: 'm1', name: 'Me Myself', deactivatedAt: null },
      { id: 'm2', name: 'Ada Example', deactivatedAt: null },
      { id: 'm3', name: 'Bob Example', deactivatedAt: '2026-11-01T00:00:00.000Z' },
    ],
  };

  it('is not offered to a member or a guest, and they never ask for the others', async () => {
    for (const role of ['member', 'guest'] as const) {
      show('en', role);
      await screen.findByRole('heading', { name: 'Personal tokens' });
      expect(screen.queryByRole('combobox', { name: 'Member' })).toBeNull();
      cleanup();
    }
    expect(admin.adminApi.members).not.toHaveBeenCalled();
    expect(api.fetchMcpAccess).toHaveBeenCalledTimes(2);
    for (const [, opts] of api.fetchMcpAccess.mock.calls) expect(opts).toBeUndefined();
  });

  it('lets an admin look at another member, end their connection and revoke their token, but not add one', async () => {
    const user = userEvent.setup();
    admin.adminApi.members.mockResolvedValue(members);
    api.fetchMcpAccess.mockImplementation(async (_ws: string, opts?: { memberId?: string }) =>
      opts?.memberId === 'm2'
        ? {
            tokens: [token({ id: 't2', memberId: 'm2', name: 'Ada script' })],
            connections: [grant({ id: 'g2', memberId: 'm2', clientName: 'Ada client' })],
          }
        : { tokens: [token()], connections: [grant()] },
    );
    api.revokeMcpConnection.mockResolvedValue(undefined);
    show('en', 'admin');

    const picker = await screen.findByRole('combobox', { name: 'Member' });
    // The picker is there before the members are: wait for them, then read the list.
    await within(picker).findByRole('option', { name: 'Ada Example' });
    expect(
      within(picker)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Me', 'Ada Example', 'Bob Example (deactivated)']);
    // And the person's own tokens (with the button to add one) arrive on their own.
    expect(await screen.findByRole('button', { name: 'Create token' })).toBeVisible();

    await user.selectOptions(picker, 'm2');
    expect(await screen.findByText('Ada script')).toBeVisible();
    expect(api.fetchMcpAccess).toHaveBeenCalledWith('w1', { memberId: 'm2' });
    // Only that member's rows, read and revoke only (the other person's list is gone once Ada's has arrived).
    await waitFor(() => expect(screen.queryByText('Release script')).toBeNull());
    expect(screen.queryByText('Example client', { selector: '.access-row__name' })).toBeNull();
    expect(screen.getByText('Ada client', { selector: '.access-row__name' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull();
    expect(screen.getByText(/looking at the access of Ada Example/)).toBeVisible();
    await waitFor(() => expect(api.fetchMcpCalls).toHaveBeenCalledWith('w1', { member: 'm2' }));

    await user.click(screen.getByRole('button', { name: 'Disconnect Ada client' }));
    const dialog = await screen.findByRole('dialog', { name: 'Disconnect Ada client?' });
    expect(within(dialog).getAllByText(/Ada Example/).length).toBeGreaterThan(0);
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(api.revokeMcpConnection).toHaveBeenCalledWith('w1', 'g2'));

    // Back to oneself: their own list, and the button to add a token is back.
    await user.selectOptions(picker, 'm1');
    expect(await screen.findByRole('button', { name: 'Create token' })).toBeVisible();
    expect(screen.queryByText('Ada script')).toBeNull();
  });
});
