// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { createDialog } from '../issues/create-store.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { Header } from './Header.tsx';

const workspace: SessionWorkspace = {
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role: 'owner',
};
const team = (movingFrom: SyncedTeam['moving_from']): SyncedTeam => ({
  id: 't1',
  workspace_id: 'w1',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: movingFrom,
});

function renderHeader(row: SyncedTeam, locale: 'en' | 'it' = 'en') {
  render(
    <LocaleProvider locale={locale}>
      <Header workspace={workspace} team={row} showSidebarButton={false} onOpenSidebar={() => {}} />
    </LocaleProvider>,
  );
}

afterEach(() => createDialog.close());

describe('Header: Create issue in a team that is being moved', () => {
  it('opens the dialog in an ordinary team', async () => {
    renderHeader(team(null));

    await userEvent.click(screen.getByTestId('create-issue'));

    expect(createDialog.get()).not.toBeNull();
  });

  it('is disabled with its reason in a held team and still reachable by keyboard; pressing it asks the host, which answers with the reason', async () => {
    renderHeader(team('linear'));

    const create = screen.getByTestId('create-issue');
    expect(create).toHaveAttribute('aria-disabled', 'true');
    expect(create).toHaveAccessibleDescription(
      'This team is still being moved from Linear. Create new issues there until an admin finishes the move.',
    );
    create.focus();
    expect(create).toHaveFocus();
    await userEvent.click(create);

    // The host (see CreateIssueHost.test) turns this request into the toast and opens no dialog.
    expect(createDialog.get()).not.toBeNull();
  });

  it('gives the reason in Italian', () => {
    renderHeader(team('linear'), 'it');

    expect(screen.getByTestId('create-issue')).toHaveAccessibleDescription(
      'Questo team è ancora in fase di spostamento da Linear. Crea le nuove issue in Linear finché un amministratore non conclude lo spostamento.',
    );
  });
});
