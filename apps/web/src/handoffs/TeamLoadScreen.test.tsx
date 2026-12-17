// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { TeamLoadPerson } from './types.ts';

const api = vi.hoisted(() => ({ fetchTeamLoad: vi.fn() }));
vi.mock('./api.ts', () => api);

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { TeamLoadScreen } = await import('./TeamLoadScreen.tsx');

const shell = (role: 'member' | 'guest'): ShellState => ({
  workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
  teams: [],
  teamsReady: true,
  team: null,
});

const ANN = { id: 'ann', name: 'Ann Sender', handle: 'ann' };
const person = (id: string, name: string, open: TeamLoadPerson['open'] = []): TeamLoadPerson => ({
  id,
  name,
  handle: id,
  open,
});
const open = (title: string, status: 'new' | 'downloaded' | 'working' = 'new') => ({
  handoffId: title,
  number: 1,
  title,
  sender: ANN,
  createdAt: '2026-01-02T10:00:00.000Z',
  status,
});

function show(role: 'member' | 'guest' = 'member', locale: 'en' | 'it' = 'en') {
  return render(
    <LocaleProvider locale={locale}>
      <ShellContext.Provider value={shell(role)}>
        <TeamLoadScreen />
      </ShellContext.Provider>
    </LocaleProvider>,
  );
}

beforeEach(() => {
  api.fetchTeamLoad.mockReset().mockResolvedValue([]);
  nav.navigate.mockReset();
});
afterEach(() => cleanup());

describe('the team load screen', () => {
  it('team load marks a person with no open handoff as free, and lists free people first', async () => {
    api.fetchTeamLoad.mockResolvedValue([
      person('bob', 'Bob Busy', [open('Quarterly numbers', 'working')]),
      person('cat', 'Cat Free'),
    ]);
    show();
    const rows = await screen.findAllByRole('listitem', { name: /Bob Busy|Cat Free/ });
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['Cat Free', 'Bob Busy']);
    expect(within(rows[0] as HTMLElement).getByText('Free')).toBeTruthy();
    const busy = rows[1] as HTMLElement;
    expect(within(busy).queryByText('Free')).toBeNull();
    expect(within(busy).getByText('Quarterly numbers')).toBeTruthy();
    expect(within(busy).getByText(/Ann Sender/)).toBeTruthy();
    expect(within(busy).getByText('Working')).toBeTruthy();
  });

  it('counts the open handoffs of a person', async () => {
    api.fetchTeamLoad.mockResolvedValue([
      person('bob', 'Bob Busy', [open('One'), open('Two', 'working')]),
    ]);
    show();
    expect(await screen.findByText('2 open')).toBeTruthy();
  });

  it('shows titles only: nothing but what the answer holds', async () => {
    api.fetchTeamLoad.mockResolvedValue([person('bob', 'Bob Busy', [open('Only a title')])]);
    show();
    await screen.findByText('Only a title');
    expect(api.fetchTeamLoad).toHaveBeenCalledWith('w');
  });

  it('a guest has no team load: the route redirects to the Inbox without asking', async () => {
    show('guest');
    expect(nav.navigate).toHaveBeenCalledWith('/inbox', { replace: true });
    expect(api.fetchTeamLoad).not.toHaveBeenCalled();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('says so when nobody is on the list', async () => {
    show();
    expect(await screen.findByText('Nobody to show')).toBeTruthy();
  });
});
