// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CycleStats, CycleStatsDay } from '@torch/shared/planning/cycle-stats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { makeData, makeRow } from '../issues/testing.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { SyncedCycle, SyncedTeam } from '../sync/collections.ts';

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));
vi.mock('../sync/shapes.ts', () => ({ useShape: () => ({}) }));

const shown = vi.hoisted(() => ({ rows: [] as { id: string }[], data: undefined as unknown }));
vi.mock('../issues/IssuesView.tsx', () => ({
  IssuesView: (props: { rows: { id: string; identifier: string }[]; data: unknown }) => {
    shown.rows = props.rows;
    shown.data = props.data;
    return (
      <ul data-testid="issues-view">
        {props.rows.map((row) => (
          <li key={row.id}>{row.identifier}</li>
        ))}
      </ul>
    );
  },
}));

const issueRows = { rows: [] as ReturnType<typeof makeRow>[] };
vi.mock('../issues/data.ts', () => ({
  useTeamData: () => makeData(),
  useIssueRows: () => ({ rows: issueRows.rows, ready: true }),
}));
vi.mock('../issues/useSavedViews.ts', () => ({
  useSavedViews: () => ({ views: [], ready: true, failed: false, teamGone: false }),
}));
vi.mock('../issues/mutate.ts', () => ({
  updateIssue: vi.fn(async () => undefined),
  setArchived: vi.fn(async () => undefined),
}));

const feed = {
  rows: [] as SyncedCycle[],
  stats: null as CycleStats | null,
  zone: 'Europe/Rome' as string | null,
};
const detail = vi.hoisted(() => ({ reload: vi.fn(), complete: vi.fn() }));
vi.mock('./useCycles.ts', async (original) => {
  const real = await original<typeof import('./useCycles.ts')>();
  return {
    ...real,
    useCycles: () => ({
      ready: true,
      groups: real.splitCycles(feed.rows),
      zone: feed.zone,
      stats: null,
      statsError: false,
    }),
    useCycleDetail: () => ({ stats: feed.stats, error: false, reload: detail.reload }),
    completeCycle: detail.complete,
  };
});

const { CycleScreen } = await import('./CycleScreen.tsx');

const TEAM: SyncedTeam = {
  id: 't',
  workspace_id: 'w',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  cycles_enabled: true,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
};
const cycle = (n: number, extra: Partial<SyncedCycle> = {}): SyncedCycle => ({
  id: `c${n}`,
  workspace_id: 'w',
  team_id: 't',
  number: n,
  name: null,
  starts_at: '2027-03-21T23:00:00Z',
  ends_at: '2027-03-28T22:00:00Z',
  started_at: null,
  completed_at: null,
  ...extra,
});
const day = (d: string, scope: number, completed: number): CycleStatsDay => ({
  day: d,
  scope,
  completed,
  scopeCount: scope - 2,
  completedCount: completed - 1,
});
const stats = (unit: CycleStats['unit'] = 'points'): CycleStats => ({
  cycleId: 'c3',
  unit,
  days: [day('2027-03-22', 10, 1), day('2027-03-23', 12, 4)],
  summary: {
    scopeAtStart: 10,
    added: 2,
    removed: 0,
    completed: 4,
    rolledOverIn: 1,
    rolledOverOut: 0,
    remaining: 8,
  },
  byState: [],
});

function Screen({
  as: role = 'member',
  locale = 'en',
  team = TEAM,
}: {
  as?: 'owner' | 'admin' | 'member' | 'guest';
  locale?: 'en' | 'it';
  team?: SyncedTeam;
}) {
  const shell: ShellState = {
    workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
    teams: [team],
    teamsReady: true,
    team,
  };
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <ShellContext.Provider value={shell}>
          <CycleScreen />
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>
  );
}

beforeEach(() => {
  window.history.replaceState({}, '', '/teams/ENG/cycles/3');
  feed.rows = [
    cycle(3, { started_at: '2027-03-21T23:00:00Z' }),
    cycle(4),
    cycle(2, { started_at: '2027-03-14T23:00:00Z', completed_at: '2027-03-21T23:00:00Z' }),
  ];
  feed.stats = stats();
  feed.zone = 'Europe/Rome';
  issueRows.rows = [
    makeRow(1, { cycle_id: 'c3' }),
    makeRow(2, { cycle_id: 'c4' }),
    makeRow(3, { cycle_id: 'c3' }),
    makeRow(4, { cycle_id: null }),
  ];
  nav.navigate.mockClear();
  detail.reload.mockReset();
  detail.complete.mockReset().mockResolvedValue({ txid: 5 });
});
afterEach(cleanup);

describe('CycleScreen', () => {
  it('lists only the issues of this cycle', () => {
    render(<Screen />);
    expect(screen.getByTestId('issues-view')).toHaveTextContent('ENG-1');
    expect(shown.rows.map((row) => row.id)).toEqual(['i1', 'i3']);
  });

  it('shows the name, the dates in the team zone and the summary numbers', () => {
    render(<Screen />);
    expect(screen.getByRole('heading', { level: 1, name: 'Cycle 3' })).toBeVisible();
    expect(screen.getByTestId('cycle-dates')).toHaveTextContent('Mar 22, 2027 – Mar 29, 2027');
    expect(screen.getByTestId('cycle-summary')).toHaveTextContent('Started with 10');
  });

  it('the unit toggle switches points and count and is hidden when no estimates exist', async () => {
    const { unmount } = render(<Screen />);
    const toggle = screen.getByRole('group', { name: 'Chart unit' });
    const points = within(toggle).getByRole('button', { name: 'Points' });
    const count = within(toggle).getByRole('button', { name: 'Issues' });
    expect(points).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('figure')[0]).toHaveTextContent('started at 10 points');
    await userEvent.click(count);
    expect(count).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('figure')[0]).toHaveTextContent('started at 8 issues');
    unmount();
    feed.stats = stats('count');
    render(<Screen />);
    expect(screen.queryByRole('group', { name: 'Chart unit' })).toBeNull();
    expect(screen.getAllByRole('figure')[0]).toHaveTextContent('issues');
  });

  it('the charts have text alternatives (summary sentence, a table behind a toggle)', async () => {
    render(<Screen />);
    const figures = screen.getAllByRole('figure');
    expect(figures).toHaveLength(2);
    for (const figure of figures) {
      expect(within(figure).getByRole('img')).toHaveAccessibleName(/points/);
      expect(within(figure).queryByRole('table')).toBeNull();
      await userEvent.click(within(figure).getByRole('button', { name: 'Show data table' }));
      expect(within(figure).getByRole('table')).toBeVisible();
    }
  });

  it('draws no chart before the cycle has a day of numbers', () => {
    feed.stats = { ...stats(), days: [] };
    render(<Screen />);
    expect(screen.queryAllByRole('figure')).toHaveLength(0);
    expect(screen.getByText('No numbers yet')).toBeVisible();
  });

  describe('Complete cycle', () => {
    it('is hidden for a guest', () => {
      render(<Screen as="guest" />);
      expect(screen.queryByRole('button', { name: 'Complete cycle' })).toBeNull();
    });

    it.each([
      ['an upcoming', 4],
      ['a completed', 2],
    ])('is hidden for %s cycle', (_label, number) => {
      window.history.replaceState({}, '', `/teams/ENG/cycles/${number}`);
      render(<Screen as="admin" />);
      expect(screen.queryByRole('button', { name: 'Complete cycle' })).toBeNull();
    });

    it.each(['member', 'admin', 'owner'] as const)(
      'is there for a %s on the active cycle',
      (role) => {
        render(<Screen as={role} />);
        expect(screen.getByRole('button', { name: 'Complete cycle' })).toBeVisible();
      },
    );

    it('asks first, then completes and reads the cycle again', async () => {
      render(<Screen />);
      await userEvent.click(screen.getByRole('button', { name: 'Complete cycle' }));
      const dialog = await screen.findByRole('dialog', { name: 'Complete Cycle 3?' });
      expect(detail.complete).not.toHaveBeenCalled();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Complete cycle' }));
      await waitFor(() => expect(detail.complete).toHaveBeenCalledWith('w', 'c3'));
      await waitFor(() => expect(detail.reload).toHaveBeenCalled());
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('cancel leaves the cycle running', async () => {
      render(<Screen />);
      await userEvent.click(screen.getByRole('button', { name: 'Complete cycle' }));
      const dialog = await screen.findByRole('dialog');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(detail.complete).not.toHaveBeenCalled();
    });

    it('says so when the cycle had already ended', async () => {
      detail.complete.mockRejectedValue(
        new ApiError(409, 'cycle_not_active', 'This cycle is not running.'),
      );
      render(<Screen />);
      await userEvent.click(screen.getByRole('button', { name: 'Complete cycle' }));
      const dialog = await screen.findByRole('dialog');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Complete cycle' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('already ended');
    });
  });

  it('a team with cycles off leaves for its issues before drawing anything', () => {
    const { container } = render(<Screen team={{ ...TEAM, cycles_enabled: false }} />);
    expect(container.querySelector('h1, h2, [data-testid="cycle-screen"]')).toBeNull();
    expect(nav.navigate).toHaveBeenCalledWith('/teams/ENG', { replace: true });
  });

  it('a number that is no cycle of the team says so and links back to the list', () => {
    window.history.replaceState({}, '', '/teams/ENG/cycles/99');
    render(<Screen />);
    expect(screen.getByText('This cycle does not exist')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to the cycles of Engineering' })).toHaveAttribute(
      'href',
      '/teams/ENG/cycles',
    );
  });

  it('EN and IT strings', () => {
    const { unmount } = render(<Screen />);
    expect(screen.getByRole('button', { name: 'Complete cycle' })).toBeVisible();
    unmount();
    render(<Screen locale="it" />);
    expect(screen.getByRole('button', { name: 'Concludi ciclo' })).toBeVisible();
    expect(screen.getByRole('group', { name: 'Unità del grafico' })).toBeVisible();
  });
});
