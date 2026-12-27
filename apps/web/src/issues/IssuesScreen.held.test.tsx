// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { IssuesScreen } from './IssuesScreen.tsx';

// What the screen hands the list: the "+" of a section is the one way in that does not go through the dialog.
const seen = vi.hoisted(() => ({ headerAction: undefined as unknown }));
vi.mock('./IssuesView.tsx', () => ({
  IssuesView: (props: { renderHeaderAction?: unknown }) => {
    seen.headerAction = props.renderHeaderAction;
    return <p>list</p>;
  },
}));
vi.mock('./data.ts', () => ({
  useTeamData: () => ({ states: [], statesReady: true }),
  useIssueRows: () => ({ rows: [], ready: true }),
}));
vi.mock('../sync/shapes.ts', () => ({ useShape: () => ({}) }));
vi.mock('./useViewState.ts', () => ({ useViewState: () => ({}) }));
vi.mock('./useSavedViews.ts', () => ({ useSavedViews: () => ({}) }));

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

function show(row: SyncedTeam) {
  window.history.replaceState({}, '', '/teams/ENG');
  seen.headerAction = undefined;
  render(
    <LocaleProvider locale="en">
      <ShellContext.Provider
        value={{
          workspace: { id: 'w1', name: 'Demo', slug: 'demo', memberId: 'm1', role: 'owner' },
          teams: [row],
          teamsReady: true,
          team: row,
        }}
      >
        <IssuesScreen locale="en" />
      </ShellContext.Provider>
    </LocaleProvider>,
  );
}

describe('IssuesScreen in a team that is being moved', () => {
  it('offers the "+" of a section in an ordinary team', () => {
    show(team(null));

    expect(screen.getByText('list')).toBeInTheDocument();
    expect(seen.headerAction).toBeTypeOf('function');
  });

  it('offers no "+" in a held team: it would add an issue the server refuses', () => {
    show(team('linear'));

    expect(screen.getByText('list')).toBeInTheDocument();
    expect(seen.headerAction).toBeUndefined();
  });
});
