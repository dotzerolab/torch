// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api.ts';
import { ToastProvider } from '../../design/components/Toast.tsx';
import { LocaleProvider } from '../../design/locale.tsx';
import { token } from '../../test/mcp-access.ts';

const api = vi.hoisted(() => ({ createPersonalToken: vi.fn(), revokePersonalToken: vi.fn() }));
vi.mock('./api.ts', () => api);

const { TokensSection } = await import('./TokensSection.tsx');

type Props = Partial<Parameters<typeof TokensSection>[0]>;
function show(props: Props = {}, locale: 'en' | 'it' = 'en') {
  const onChanged = vi.fn();
  render(
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <TokensSection
          workspaceId="w1"
          memberRole="member"
          offeredScopes={['read', 'write', 'handoffs']}
          tokens={[token()]}
          viewedName={null}
          canCreate
          onChanged={onChanged}
          {...props}
        />
      </ToastProvider>
    </LocaleProvider>,
  );
  return { onChanged };
}

beforeEach(() => {
  api.createPersonalToken.mockReset();
  api.revokePersonalToken.mockReset().mockResolvedValue(undefined);
});
afterEach(() => cleanup());

describe('the personal tokens', () => {
  it('lists each token with its prefix, scopes and dates, and never anything that could open it', () => {
    show({
      tokens: [
        token({ lastUsedAt: '2026-12-20T08:30:00.000Z' }),
        token({ id: 't2', name: 'Other' }),
      ],
    });
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const first = within(rows[0] as HTMLElement);
    expect(first.getByText('Release script')).toBeVisible();
    expect(first.getByText('trchp_Ab3x…')).toBeVisible();
    expect(first.getByText('Read')).toBeVisible();
    expect(first.getByText('Write')).toBeVisible();
    expect(first.getByText(/Created/)).toHaveTextContent('Dec 1, 2026');
    expect(first.getByText(/Expires/)).toHaveTextContent('Mar 1, 2027');
    expect(first.getByText(/Last used/)).toHaveTextContent('Dec 20, 2026');
    expect(within(rows[1] as HTMLElement).getByText('Not used yet')).toBeVisible();
  });

  it('says when there is no token', () => {
    show({ tokens: [] });
    expect(screen.getByText('No personal tokens.')).toBeVisible();
  });

  it('shows revoked and expired tokens greyed, with no Revoke button', () => {
    show({
      tokens: [
        token({ id: 'r1', name: 'Old one', revokedAt: '2026-12-10T10:00:00.000Z' }),
        token({ id: 'e1', name: 'Lapsed', expiresAt: '2020-01-01T12:00:00.000Z' }),
        token({ id: 'l1', name: 'Live one' }),
      ],
    });
    const revoked = screen.getByText('Old one').closest('li') as HTMLElement;
    const lapsed = screen.getByText('Lapsed').closest('li') as HTMLElement;
    const live = screen.getByText('Live one').closest('li') as HTMLElement;
    expect(revoked).toHaveAttribute('data-ended', 'true');
    expect(within(revoked).getByText(/Revoked Dec 10, 2026/)).toBeVisible();
    expect(within(revoked).queryByRole('button', { name: /Revoke/ })).toBeNull();
    expect(lapsed).toHaveAttribute('data-ended', 'true');
    expect(within(lapsed).getByText(/Expired Jan 1, 2020/)).toBeVisible();
    expect(live).not.toHaveAttribute('data-ended');
    expect(within(live).getByRole('button', { name: 'Revoke Live one' })).toBeVisible();
  });

  it('asks first, naming the token, and only then calls DELETE', async () => {
    const user = userEvent.setup();
    const { onChanged } = show();
    await user.click(screen.getByRole('button', { name: 'Revoke Release script' }));

    const dialog = await screen.findByRole('dialog', { name: /Revoke .Release script.\?/ });
    expect(within(dialog).getByText(/trchp_Ab3x…/)).toBeVisible();
    expect(within(dialog).getByText(/stops working right away/)).toBeVisible();
    expect(api.revokePersonalToken).not.toHaveBeenCalled();

    // Cancel leaves it alone.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.revokePersonalToken).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Revoke Release script' }));
    const again = await screen.findByRole('dialog');
    await user.click(within(again).getByRole('button', { name: 'Revoke token' }));
    await waitFor(() => expect(api.revokePersonalToken).toHaveBeenCalledWith('w1', 't1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(/Release script.* revoked/)).toBeVisible();
  });

  it('puts focus on Cancel, not on the destructive button, when it asks', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Revoke Release script' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('keeps the dialog open and says why when the server refuses', async () => {
    const user = userEvent.setup();
    api.revokePersonalToken.mockRejectedValue(new ApiError(404, 'not_found', 'Not found.'));
    const { onChanged } = show();
    await user.click(screen.getByRole('button', { name: 'Revoke Release script' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke token' }));
    expect(await within(dialog).findByRole('alert')).toBeVisible();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('names the member when an owner or admin revokes the token of somebody else', async () => {
    const user = userEvent.setup();
    show({ viewedName: 'Ada Example', canCreate: false });
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Revoke Release script' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Ada Example/)).toBeVisible();
  });

  it('keeps the "acts as you" intro for oneself and leaves it out when looking at somebody else', () => {
    show();
    expect(screen.getByText(/A token acts as you/)).toBeVisible();
    cleanup();
    show({ viewedName: 'Ada Example', canCreate: false });
    expect(screen.queryByText(/A token acts as you/)).toBeNull();
  });

  it('offers Create token to the person themself and opens the dialog', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Create token' }));
    expect(await screen.findByRole('dialog', { name: 'Create a personal token' })).toBeVisible();
  });

  it('refreshes the list after a token is made, without the secret reaching the page', async () => {
    const user = userEvent.setup();
    api.createPersonalToken.mockResolvedValue({
      token: token({ id: 't9' }),
      secret: 'not-shown-here',
    });
    const { onChanged } = show();
    await user.click(screen.getByRole('button', { name: 'Create token' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: 'Name' }), 'New');
    await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
    await within(dialog).findByDisplayValue('not-shown-here');
    expect(onChanged).toHaveBeenCalledWith();
  });

  it('renders in Italian', () => {
    show({}, 'it');
    expect(screen.getByRole('heading', { name: 'Token personali' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Crea token' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Revoca Release script' })).toBeVisible();
  });
});
