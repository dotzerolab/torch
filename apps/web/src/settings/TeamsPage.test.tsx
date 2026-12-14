// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';

vi.mock('../shell/useTeams.ts', () => ({
  useTeams: () => ({
    ready: true,
    teams: [
      { id: 'team-eng', workspace_id: 'w1', key: 'ENG', name: 'Engineering', private: false },
    ],
  }),
}));
vi.mock('../sync/shapes.ts', () => ({
  membersCollection: () => ({ preload: vi.fn() }),
  teamsCollection: () => ({}),
}));
vi.mock('../sync/collections.ts', () => ({ awaitSynced: vi.fn() }));
vi.mock('./admin-api.ts', () => ({
  adminApi: {
    privateTeams: vi.fn(async () => ({ teams: [] })),
    getTeamSettings: vi.fn(() => new Promise(() => {})),
  },
}));
vi.mock('../cycles/useCycles.ts', () => ({ useActiveCycleEnd: () => undefined }));
vi.mock('./TeamMembersDialog.tsx', () => ({ TeamMembersDialog: () => null }));

const { TeamsPage } = await import('./TeamsPage.tsx');

const workspace = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role,
});
const renderPage = (role: SessionWorkspace['role']) =>
  render(
    <LocaleProvider locale="en">
      <ToastProvider>
        <TeamsPage workspace={workspace(role)} />
      </ToastProvider>
    </LocaleProvider>,
  );

afterEach(cleanup);

describe('TeamsPage settings button', () => {
  it.each(['owner', 'admin'] as const)('%s opens the settings of a team', async (role) => {
    renderPage(role);
    await userEvent.click(await screen.findByTestId('team-settings-open-ENG'));
    expect(await screen.findByRole('dialog', { name: 'Settings of Engineering' })).toBeVisible();
  });

  it.each(['member', 'guest'] as const)('%s sees no settings button', async (role) => {
    renderPage(role);
    await screen.findByTestId('team-row-ENG');
    expect(screen.queryByTestId('team-settings-open-ENG')).toBeNull();
  });
});
