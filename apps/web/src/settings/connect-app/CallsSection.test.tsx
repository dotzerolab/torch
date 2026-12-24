// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../design/locale.tsx';
import { call } from '../../test/mcp-access.ts';

const api = vi.hoisted(() => ({ fetchMcpCalls: vi.fn() }));
vi.mock('./api.ts', () => api);

const { CallsSection } = await import('./CallsSection.tsx');

function show(memberId?: string, locale: 'en' | 'it' = 'en') {
  return render(
    <LocaleProvider locale={locale}>
      <CallsSection workspaceId="w1" memberId={memberId} />
    </LocaleProvider>,
  );
}

beforeEach(() => {
  api.fetchMcpCalls.mockReset();
});
afterEach(() => cleanup());

describe('the call history', () => {
  it('shows the time, the client, the tool, how it went and how long it took', async () => {
    api.fetchMcpCalls.mockResolvedValue({
      items: [
        call(),
        call({
          id: 'c2',
          tool: 'issue_create',
          outcome: 'refused',
          durationMs: 7,
          clientName: 'Script',
        }),
      ],
      nextCursor: null,
    });
    show();
    const rows = await screen.findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const first = within(rows[0] as HTMLElement);
    expect(first.getByText('Example client')).toBeVisible();
    expect(first.getByText('issue_search')).toBeVisible();
    expect(first.getByText('Done')).toBeVisible();
    expect(first.getByText('42 ms')).toBeVisible();
    expect(first.getByText(/Dec 20, 2026/)).toBeVisible();
    const second = within(rows[1] as HTMLElement);
    expect(second.getByText('Refused')).toBeVisible();
    expect(second.getByText('Script')).toBeVisible();
    expect(api.fetchMcpCalls).toHaveBeenCalledWith('w1', {});
    // A history that ends has nothing more to load.
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('pages with the cursor the server gave, until there is none', async () => {
    const user = userEvent.setup();
    api.fetchMcpCalls
      .mockResolvedValueOnce({ items: [call({ id: 'a', tool: 'me' })], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ items: [call({ id: 'b', tool: 'team_list' })], nextCursor: null });
    show();
    await screen.findByText('me');
    await user.click(screen.getByRole('button', { name: 'Show more' }));

    await waitFor(() => expect(screen.getByText('team_list')).toBeVisible());
    expect(api.fetchMcpCalls).toHaveBeenLastCalledWith('w1', { cursor: 'cursor-1' });
    expect(screen.getByText('me')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('asks for the history of the chosen member', async () => {
    api.fetchMcpCalls.mockResolvedValue({ items: [], nextCursor: null });
    show('m2');
    expect(await screen.findByText('No calls yet.')).toBeVisible();
    expect(api.fetchMcpCalls).toHaveBeenCalledWith('w1', { member: 'm2' });
  });

  it('says when it cannot read the history, and tries again on request', async () => {
    const user = userEvent.setup();
    api.fetchMcpCalls
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce({ items: [call()], nextCursor: null });
    show();
    expect(await screen.findByRole('alert')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('issue_search')).toBeVisible();
  });

  it('tells that only the tool and the outcome are kept', async () => {
    api.fetchMcpCalls.mockResolvedValue({ items: [], nextCursor: null });
    show();
    expect(await screen.findByText(/never what was sent or answered/)).toBeVisible();
  });

  it('renders in Italian', async () => {
    api.fetchMcpCalls.mockResolvedValue({ items: [call()], nextCursor: null });
    show(undefined, 'it');
    expect(await screen.findByRole('heading', { name: 'Chiamate recenti' })).toBeVisible();
    expect(await screen.findByText('Riuscita')).toBeVisible();
  });
});
