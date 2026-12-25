// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Brand } from '@torch/shared/brand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import type { SyncedTeam } from '../sync/collections.ts';
import { Sidebar } from './Sidebar.tsx';

const triage = vi.hoisted(() => ({ counts: [] as { teamId: string; count: number }[] }));
vi.mock('../triage/useTriageCounts.ts', () => ({ useTriageCounts: () => triage }));
const inbox = vi.hoisted(() => ({ unread: 0, asked: [] as string[][] }));
vi.mock('../inbox/useUnreadCount.ts', () => ({
  useUnreadCount: (workspaceId: string, memberId: string) => {
    inbox.asked.push([workspaceId, memberId]);
    return inbox.unread;
  },
}));
// The saved views of the active team read the network; the sidebar tests do not need them.
vi.mock('../issues/SavedViews.tsx', () => ({ SavedViews: () => null }));

const brand: Brand = {
  productName: 'Acme Tasks',
  logoLight: '/acme/logo-light.svg',
  logoDark: '/acme/logo-dark.svg',
  favicon: '/acme/favicon.svg',
  accentColor: '#3366ff',
  emailSenderName: 'Acme Tasks',
  emailSenderAddress: 'no-reply@acme.example',
};

const workspace = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role,
});
const team = (key: string, over: Partial<SyncedTeam> = {}): SyncedTeam => ({
  id: `t-${key}`,
  workspace_id: 'w1',
  key,
  name: key === 'ENG' ? 'Engineering' : 'Operations',
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
  ...over,
});

function renderSidebar(role: SessionWorkspace['role'], teams: SyncedTeam[], activeTeamKey = 'ENG') {
  const current = workspace(role);
  return render(
    <LocaleProvider locale="en">
      <Sidebar
        brand={brand}
        theme="light"
        workspaces={[current]}
        workspace={current}
        onSelectWorkspace={() => {}}
        teams={teams}
        activeTeamKey={activeTeamKey}
      />
    </LocaleProvider>,
  );
}

beforeEach(() => {
  triage.counts = [];
  inbox.unread = 0;
  inbox.asked = [];
  window.history.replaceState({}, '', '/teams/ENG');
});
afterEach(() => window.history.replaceState({}, '', '/'));

describe('Sidebar planning entries', () => {
  it('shows Projects, Roadmap and Initiatives to an owner, as links', () => {
    renderSidebar('owner', [team('ENG')]);

    expect(screen.getByRole('link', { name: 'Projects' })).toHaveAttribute('href', '/projects');
    expect(screen.getByRole('link', { name: 'Roadmap' })).toHaveAttribute('href', '/roadmap');
    expect(screen.getByRole('link', { name: 'Initiatives' })).toHaveAttribute(
      'href',
      '/initiatives',
    );
  });

  it('shows Projects and Roadmap to a guest and hides Initiatives', () => {
    renderSidebar('guest', [team('ENG')]);

    expect(screen.getByRole('link', { name: 'Projects' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Roadmap' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Initiatives' })).not.toBeInTheDocument();
  });

  it('marks the planning screen on view, and no team', () => {
    window.history.replaceState({}, '', '/roadmap');
    renderSidebar('member', [team('ENG')], '');

    expect(screen.getByRole('link', { name: 'Roadmap' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Projects' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: /Engineering/ })).not.toHaveAttribute('aria-current');
  });

  it('lists Sent for everyone and Team load and Report for everyone but a guest', () => {
    const { unmount } = renderSidebar('member', [team('ENG')]);
    expect(screen.getByRole('link', { name: 'Sent' })).toHaveAttribute('href', '/inbox/sent');
    expect(screen.getByRole('link', { name: 'Team load' })).toHaveAttribute('href', '/team-load');
    expect(screen.getByRole('link', { name: 'Report' })).toHaveAttribute('href', '/report');
    unmount();
    renderSidebar('guest', [team('ENG')]);
    expect(screen.getByRole('link', { name: 'Sent' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Team load' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Report' })).toBeNull();
  });

  it('marks the screen it is on', () => {
    window.history.replaceState({}, '', '/team-load');
    renderSidebar('member', [team('ENG')], '');
    expect(screen.getByRole('link', { name: 'Team load' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Report' })).not.toHaveAttribute('aria-current');
  });

  it('links the Inbox, with no badge when nothing is unread', () => {
    renderSidebar('owner', [team('ENG')]);

    const link = screen.getByRole('link', { name: 'Inbox' });
    expect(link).toHaveAttribute('href', '/inbox');
    expect(link).not.toHaveAttribute('aria-current');
    expect(link.querySelector('.sidebar__count')).toBeNull();
    expect(inbox.asked[0]).toEqual(['w1', 'm1']);
  });

  it('shows the unread count on the Inbox, and caps a long one', () => {
    inbox.unread = 3;
    const { unmount } = renderSidebar('member', [team('ENG')]);
    expect(
      screen.getByRole('link', { name: /Inbox/ }).querySelector('.sidebar__count'),
    ).toHaveTextContent('3');
    expect(screen.getByText('3 unread')).toBeInTheDocument();
    unmount();

    inbox.unread = 250;
    renderSidebar('member', [team('ENG')]);
    expect(
      screen.getByRole('link', { name: /Inbox/ }).querySelector('.sidebar__count'),
    ).toHaveTextContent('99+');
  });

  it('marks the Inbox as the current page on its screens, and no team', () => {
    window.history.replaceState({}, '', '/inbox');
    const { unmount } = renderSidebar('member', [team('ENG')], '');
    expect(screen.getByRole('link', { name: 'Inbox' })).toHaveAttribute('aria-current', 'page');
    unmount();

    window.history.replaceState({}, '', '/inbox/handoffs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    renderSidebar('member', [team('ENG')], '');
    expect(screen.getByRole('link', { name: 'Inbox' })).toHaveAttribute('aria-current', 'page');
  });

  it('opens the Inbox on a plain click', async () => {
    renderSidebar('owner', [team('ENG')]);

    await userEvent.click(screen.getByRole('link', { name: 'Inbox' }));
    expect(window.location.pathname).toBe('/inbox');
  });

  it('navigates on a plain click', async () => {
    renderSidebar('owner', [team('ENG')]);

    await userEvent.click(screen.getByRole('link', { name: 'Projects' }));
    expect(window.location.pathname).toBe('/projects');
  });
});

describe('Sidebar cycles and triage per team', () => {
  it('hides Cycles when the team has cycles off and Triage when it has triage off', () => {
    renderSidebar('owner', [team('ENG')]);

    expect(screen.queryByRole('link', { name: 'Cycles' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Triage' })).not.toBeInTheDocument();
  });

  it('shows Cycles under a team that has them on, and nowhere else', () => {
    renderSidebar('member', [team('ENG', { cycles_enabled: true }), team('OPS')]);

    const cycles = screen.getAllByRole('link', { name: 'Cycles' });
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toHaveAttribute('href', '/teams/ENG/cycles');
    expect(screen.queryByRole('link', { name: 'Triage' })).not.toBeInTheDocument();
  });

  it('shows Triage under a team that has it on, with the count of its queue', () => {
    triage.counts = [{ teamId: 't-OPS', count: 3 }];
    renderSidebar('member', [team('ENG'), team('OPS', { triage_enabled: true })]);

    const link = screen.getByRole('link', { name: /Triage/ });
    expect(link).toHaveAttribute('href', '/teams/OPS/triage');
    expect(within(link).getByText('3')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Triage/ })).toHaveLength(1);
  });

  it('shows no count for an empty queue', () => {
    triage.counts = [{ teamId: 't-OPS', count: 0 }];
    renderSidebar('member', [team('OPS', { triage_enabled: true })], 'OPS');

    const link = screen.getByRole('link', { name: 'Triage' });
    expect(within(link).queryByText('0')).not.toBeInTheDocument();
  });

  it('hides Triage from a guest: they cannot take an issue out of the queue', () => {
    renderSidebar('guest', [team('ENG', { triage_enabled: true, cycles_enabled: true })]);

    expect(screen.queryByRole('link', { name: /Triage/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Cycles' })).toBeInTheDocument();
  });

  it('marks the cycles screen of a team as the current page', () => {
    window.history.replaceState({}, '', '/teams/ENG/cycles/3');
    renderSidebar('member', [team('ENG', { cycles_enabled: true })]);

    expect(screen.getByRole('link', { name: 'Cycles' })).toHaveAttribute('aria-current', 'page');
  });
});
