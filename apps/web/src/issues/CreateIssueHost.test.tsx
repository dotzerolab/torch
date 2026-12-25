// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { CreateIssueHost } from './CreateIssueHost.tsx';
import { createDialog } from './create-store.ts';

// The dialog itself is tested on its own; here only whether the host opens it.
vi.mock('./CreateIssueDialog.tsx', () => ({
  CreateIssueDialog: () => <div role="dialog" aria-label="New issue" />,
}));
vi.mock('./data.ts', () => ({ useTeamData: () => ({ statesReady: true }) }));
vi.mock('../templates/useTemplates.ts', () => ({ useTemplates: () => ({ templates: [] }) }));
vi.mock('../comments/useActor.ts', () => ({ useActor: () => ({ actor: {}, team: null }) }));

const team = (id: string, key: string, movingFrom: SyncedTeam['moving_from']): SyncedTeam => ({
  id,
  workspace_id: 'w1',
  key,
  name: key,
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: movingFrom,
});
const HELD = team('t1', 'ENG', 'linear');
const FREE = team('t2', 'OPS', null);
const REASON =
  'This team is still being moved from Linear. Create new issues there until an admin finishes the move.';

function renderHost(path: string, current: SyncedTeam) {
  window.history.replaceState({}, '', path);
  const shell: ShellState = {
    workspace: { id: 'w1', name: 'Demo', slug: 'demo', memberId: 'm1', role: 'owner' },
    teams: [HELD, FREE],
    teamsReady: true,
    team: current,
  };
  render(
    <LocaleProvider locale="en">
      <ToastProvider>
        <ShellContext.Provider value={shell}>
          <CreateIssueHost />
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>,
  );
}

beforeEach(() => createDialog.close());
afterEach(() => createDialog.close());

describe('CreateIssueHost in a team that is being moved', () => {
  it('opens the dialog in an ordinary team', async () => {
    renderHost('/teams/OPS', FREE);

    act(() => createDialog.open());

    expect(await screen.findByRole('dialog', { name: 'New issue' })).toBeInTheDocument();
  });

  it.each([
    ['the c key', async () => userEvent.keyboard('c')],
    ['the palette command', async () => act(() => createDialog.open())],
    [
      'a sub-issue button',
      async () => act(() => createDialog.open({ teamId: 't1', parentId: 'p1' }, 'ENG-1')),
    ],
    [
      'another team’s button, aimed at this one',
      async () => act(() => createDialog.open({ teamId: 't1' })),
    ],
  ])('%s shows the reason and opens nothing', async (_name, act1) => {
    renderHost('/teams/ENG', HELD);

    await act1();

    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'New issue' })).not.toBeInTheDocument();
    await waitFor(() => expect(createDialog.get()).toBeNull());
  });

  it('says it once, however often the host draws again', async () => {
    renderHost('/teams/ENG', HELD);

    act(() => createDialog.open());

    await screen.findByText(REASON);
    expect(screen.getAllByText(REASON)).toHaveLength(1);
  });

  it('a held team does not stop an ordinary team in the same workspace', async () => {
    renderHost('/teams/OPS', FREE);

    act(() => createDialog.open({ teamId: 't2' }));

    expect(await screen.findByRole('dialog', { name: 'New issue' })).toBeInTheDocument();
    expect(screen.queryByText(REASON)).not.toBeInTheDocument();
  });
});
