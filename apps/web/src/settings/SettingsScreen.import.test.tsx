// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext } from '../shell/ShellContext.ts';
import { SettingsScreen } from './SettingsScreen.tsx';

vi.mock('./import/ImportScreen.tsx', () => ({ ImportScreen: () => <p>import screen</p> }));
vi.mock('./ProfilePage.tsx', () => ({ ProfilePage: () => <p>profile page</p> }));

const as = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role,
});

function open(role: SessionWorkspace['role']) {
  window.history.replaceState({}, '', '/settings/import');
  render(
    <LocaleProvider locale="en">
      <ShellContext.Provider
        value={{ workspace: as(role), teams: [], teamsReady: true, team: null }}
      >
        <SettingsScreen />
      </ShellContext.Provider>
    </LocaleProvider>,
  );
}

beforeEach(() => window.history.replaceState({}, '', '/settings/profile'));

describe('the import section of Settings', () => {
  it.each(['owner', 'admin'] as const)('is open to an %s, with its own tab', (role) => {
    open(role);

    expect(screen.getByText('import screen')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Import from Linear' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it.each(['member', 'guest'] as const)(
    'a %s has no tab for it, and its address leads to the profile',
    async (role) => {
      open(role);

      await waitFor(() => expect(window.location.pathname).toBe('/settings/profile'));
      expect(screen.queryByText('import screen')).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Import from Linear' })).not.toBeInTheDocument();
    },
  );
});
