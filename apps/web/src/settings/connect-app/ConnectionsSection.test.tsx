// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api.ts';
import { ToastProvider } from '../../design/components/Toast.tsx';
import { LocaleProvider } from '../../design/locale.tsx';
import { grant } from '../../test/mcp-access.ts';

const api = vi.hoisted(() => ({ revokeMcpConnection: vi.fn() }));
vi.mock('./api.ts', () => api);

const { ConnectionsSection } = await import('./ConnectionsSection.tsx');

function ui(props: Partial<Parameters<typeof ConnectionsSection>[0]>, locale: 'en' | 'it' = 'en') {
  const onChanged = vi.fn();
  const element = (next: Partial<Parameters<typeof ConnectionsSection>[0]>) => (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <ConnectionsSection
          workspaceId="w1"
          connections={[grant()]}
          viewedName={null}
          onChanged={onChanged}
          {...props}
          {...next}
        />
      </ToastProvider>
    </LocaleProvider>
  );
  return { element, onChanged };
}

beforeEach(() => {
  api.revokeMcpConnection.mockReset().mockResolvedValue(undefined);
});
afterEach(() => cleanup());

describe('the connections', () => {
  it('lists the client, where it returns to, its scopes and its dates', () => {
    const { element } = ui({
      connections: [
        grant(),
        grant({ id: 'g2', clientName: 'Registered client', clientKind: 'dcr', lastUsedAt: null }),
      ],
    });
    render(element({}));
    const rows = screen.getAllByRole('listitem');
    const first = within(rows[0] as HTMLElement);
    expect(first.getByText('Example client')).toBeVisible();
    expect(first.queryByText('unverified')).toBeNull();
    expect(first.getByText('Returns to client.example.test')).toBeVisible();
    expect(first.getByText('Read')).toBeVisible();
    expect(first.getByText('Handoffs')).toBeVisible();
    expect(first.getByText(/Connected Dec 2, 2026/)).toBeVisible();
    expect(first.getByText(/Last used Dec 20, 2026/)).toBeVisible();
    const second = within(rows[1] as HTMLElement);
    expect(second.getByText('unverified')).toBeVisible();
    expect(second.getByText('Not used yet')).toBeVisible();
  });

  it('says when no app is connected', () => {
    render(ui({ connections: [] }).element({}));
    expect(screen.getByText('No app is connected.')).toBeVisible();
  });

  it('asks first, naming the app, and only then disconnects; the row then shows as ended', async () => {
    const user = userEvent.setup();
    const { element, onChanged } = ui({});
    const view = render(element({}));
    await user.click(screen.getByRole('button', { name: 'Disconnect Example client' }));

    const dialog = await screen.findByRole('dialog', { name: 'Disconnect Example client?' });
    expect(
      within(dialog).getByText(/stops working right away, together with its tokens/),
    ).toBeVisible();
    expect(api.revokeMcpConnection).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(api.revokeMcpConnection).toHaveBeenCalledWith('w1', 'g1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Example client disconnected.')).toBeVisible();

    // The parent reads the list again: the connection comes back with its end date.
    view.rerender(element({ connections: [grant({ revokedAt: '2026-12-22T10:00:00.000Z' })] }));
    const row = screen.getByText('Example client').closest('li') as HTMLElement;
    expect(row).toHaveAttribute('data-ended', 'true');
    expect(within(row).getByText(/Disconnected Dec 22, 2026/)).toBeVisible();
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('does nothing when the person cancels', async () => {
    const user = userEvent.setup();
    render(ui({}).element({}));
    await user.click(screen.getByRole('button', { name: 'Disconnect Example client' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.revokeMcpConnection).not.toHaveBeenCalled();
  });

  it('keeps the dialog open and says why when the server refuses', async () => {
    const user = userEvent.setup();
    api.revokeMcpConnection.mockRejectedValue(new ApiError(404, 'not_found', 'Not found.'));
    const { element, onChanged } = ui({});
    render(element({}));
    await user.click(screen.getByRole('button', { name: 'Disconnect Example client' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    expect(await within(dialog).findByRole('alert')).toBeVisible();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('shows an expired connection as ended, with no button', () => {
    render(ui({ connections: [grant({ expiresAt: '2020-01-01T12:00:00.000Z' })] }).element({}));
    const row = screen.getByText('Example client').closest('li') as HTMLElement;
    expect(row).toHaveAttribute('data-ended', 'true');
    expect(within(row).getByText(/Expired Jan 1, 2020/)).toBeVisible();
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('names the member when somebody else ends the connection of that member', async () => {
    const user = userEvent.setup();
    render(ui({ viewedName: 'Ada Example' }).element({}));
    await user.click(screen.getByRole('button', { name: 'Disconnect Example client' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByText(/Ada Example/).length).toBeGreaterThan(0);
  });

  it('keeps the "you allowed" intro for oneself and leaves it out when looking at somebody else', () => {
    render(ui({}).element({}));
    expect(screen.getByText(/Apps you allowed to act as you/)).toBeVisible();
    cleanup();
    render(ui({ viewedName: 'Ada Example' }).element({}));
    expect(screen.queryByText(/Apps you allowed/)).toBeNull();
  });

  it('renders in Italian', () => {
    render(ui({}, 'it').element({}));
    expect(screen.getByRole('heading', { name: 'App collegate' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Scollega Example client' })).toBeVisible();
  });
});
