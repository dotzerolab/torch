// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { MembersPage } from './MembersPage.tsx';
import { SettingsLayout } from './SettingsLayout.tsx';

const workspace = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role,
});

beforeEach(() => window.history.replaceState({}, '', '/settings/profile'));

describe('SettingsLayout', () => {
  it.each(['owner', 'admin'] as const)('lists the members section for %s', (role) => {
    render(
      <LocaleProvider locale="en">
        <SettingsLayout workspace={workspace(role)}>
          <p>page</p>
        </SettingsLayout>
      </LocaleProvider>,
    );
    expect(screen.getByRole('link', { name: 'Members' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Profile' })).toHaveAttribute('aria-current', 'page');
  });

  it.each(['member', 'guest'] as const)('hides the members section from a %s', (role) => {
    render(
      <LocaleProvider locale="en">
        <SettingsLayout workspace={workspace(role)}>
          <p>page</p>
        </SettingsLayout>
      </LocaleProvider>,
    );
    expect(screen.queryByRole('link', { name: 'Members' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Teams' })).toBeVisible();
  });
});

describe('SettingsLayout tab strip', () => {
  it('scrolls the active tab into view, so a long strip on a phone shows where the person is', () => {
    window.history.replaceState({}, '', '/settings/connect-app');
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(
      <LocaleProvider locale="en">
        <SettingsLayout workspace={workspace('member')}>
          <p>page</p>
        </SettingsLayout>
      </LocaleProvider>,
    );
    const active = screen.getByRole('link', { name: 'Connect an app' });
    expect(spy.mock.contexts).toContain(active);
    expect(spy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    spy.mockRestore();
  });
});

describe('SettingsLayout tabs for workflow and labels', () => {
  const tabsOf = (role: SessionWorkspace['role']) => {
    render(
      <LocaleProvider locale="en">
        <SettingsLayout workspace={workspace(role)}>
          <p>page</p>
        </SettingsLayout>
      </LocaleProvider>,
    );
    return screen.getAllByRole('link').map((link) => link.textContent);
  };

  it.each(['owner', 'admin'] as const)('lists workflow and labels for %s', (role) => {
    expect(tabsOf(role)).toEqual([
      'Profile',
      'Notifications',
      'Teams',
      'Workflow',
      'Labels',
      'Templates',
      'Members',
      'Import from Linear',
      'Connect an app',
    ]);
  });

  it('member sees Labels but not Workflow', () => {
    expect(tabsOf('member')).toEqual([
      'Profile',
      'Notifications',
      'Teams',
      'Labels',
      'Connect an app',
    ]);
  });

  it('guest sees neither, and still can connect an app', () => {
    expect(tabsOf('guest')).toEqual(['Profile', 'Notifications', 'Teams', 'Connect an app']);
  });
});

describe('MembersPage', () => {
  it.each(['member', 'guest'] as const)(
    'shows a no-access state to a %s, and nothing else',
    (role) => {
      render(
        <LocaleProvider locale="en">
          <MembersPage workspace={workspace(role)} />
        </LocaleProvider>,
      );
      expect(screen.getByTestId('no-access')).toHaveTextContent(
        'You do not have access to this page',
      );
      expect(screen.queryByTestId('members-table')).toBeNull();
      expect(screen.queryByRole('button', { name: /Invite people/ })).toBeNull();
    },
  );
});
