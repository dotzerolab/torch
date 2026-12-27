// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CycleStats } from '@torch/shared/planning/cycle-stats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { SyncedCycle, SyncedTeam } from '../sync/collections.ts';

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const feed = {
  rows: [] as SyncedCycle[],
  ready: true,
  zone: 'Europe/Rome' as string | null,
  stats: null as CycleStats | null,
};
vi.mock('./useCycles.ts', async (original) => {
  const real = await original<typeof import('./useCycles.ts')>();
  return {
    ...real,
    useCycles: () => ({
      ready: feed.ready,
      groups: real.splitCycles(feed.rows),
      zone: feed.zone,
      stats: feed.stats,
      statsError: false,
    }),
  };
});

const { CyclesScreen } = await import('./CyclesScreen.tsx');

const TEAM: SyncedTeam = {
  id: 't1',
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
  team_id: 't1',
  number: n,
  name: null,
  starts_at: '2027-03-21T23:00:00Z',
  ends_at: '2027-03-28T22:00:00Z',
  started_at: null,
  completed_at: null,
  ...extra,
});
const done = (n: number) =>
  cycle(n, {
    started_at: '2027-01-01T00:00:00Z',
    completed_at: '2027-01-08T00:00:00Z',
    starts_at: `2027-01-${String(n).padStart(2, '0')}T00:00:00Z`,
  });

const stats = (extra: Partial<CycleStats> = {}): CycleStats => ({
  cycleId: 'c3',
  unit: 'points',
  days: [{ day: '2027-03-22', scope: 10, completed: 4, scopeCount: 5, completedCount: 1 }],
  summary: {
    scopeAtStart: 10,
    added: 0,
    removed: 0,
    completed: 4,
    rolledOverIn: 0,
    rolledOverOut: 0,
    remaining: 6,
  },
  byState: [],
  ...extra,
});

function Screen({
  locale = 'en',
  team = TEAM,
  as: role = 'member',
}: {
  locale?: 'en' | 'it';
  team?: SyncedTeam;
  as?: 'owner' | 'admin' | 'member' | 'guest';
}) {
  const shell: ShellState = {
    workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
    teams: [team],
    teamsReady: true,
    team,
  };
  return (
    <LocaleProvider locale={locale}>
      <ShellContext.Provider value={shell}>
        <CyclesScreen />
      </ShellContext.Provider>
    </LocaleProvider>
  );
}

beforeEach(() => {
  window.history.replaceState({}, '', '/teams/ENG/cycles');
  feed.rows = [
    cycle(4),
    cycle(3, { started_at: '2027-03-21T23:00:00Z' }),
    cycle(2, { started_at: '2027-03-14T23:00:00Z', completed_at: '2027-03-21T23:00:00Z' }),
  ];
  feed.ready = true;
  feed.zone = 'Europe/Rome';
  feed.stats = stats();
  nav.navigate.mockClear();
});
afterEach(cleanup);

describe('CyclesScreen', () => {
  it('a team with cycles off redirects to its issues with no flash', () => {
    const { container } = render(<Screen team={{ ...TEAM, cycles_enabled: false }} />);
    // The first paint is already empty: no heading, no section, no empty state.
    expect(container.querySelector('h1, h2, [data-testid="cycles-screen"]')).toBeNull();
    expect(screen.queryByText('No cycles yet')).toBeNull();
    expect(nav.navigate).toHaveBeenCalledWith('/teams/ENG', { replace: true });
  });

  it('the active cycle is first and shows percent done by unit', () => {
    render(<Screen />);
    const cards = screen.getAllByTestId(/^cycle-card-/);
    expect(cards.map((card) => card.getAttribute('data-testid'))).toEqual([
      'cycle-card-3',
      'cycle-card-4',
      'cycle-card-2',
    ]);
    const bar = within(cards[0] as HTMLElement).getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '40');
    expect(cards[0]).toHaveTextContent('40% of points done');
    // Only the active one has a bar.
    expect(screen.getAllByRole('progressbar')).toHaveLength(1);
  });

  it('counts issues when the cycle has no estimates', () => {
    feed.stats = stats({ unit: 'count' });
    render(<Screen />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '20');
    expect(screen.getByTestId('cycle-card-3')).toHaveTextContent('20% of issues done');
  });

  it('dates render in the team zone, not the viewer’s', () => {
    const { unmount } = render(<Screen />);
    expect(screen.getByTestId('cycle-card-3')).toHaveTextContent('Mar 22, 2027 – Mar 29, 2027');
    unmount();
    feed.zone = 'America/Los_Angeles';
    render(<Screen />);
    expect(screen.getByTestId('cycle-card-3')).toHaveTextContent('Mar 21, 2027 – Mar 28, 2027');
  });

  it('draws no dates until the zone is known', () => {
    feed.zone = null;
    render(<Screen />);
    expect(screen.getByTestId('cycle-card-3')).not.toHaveTextContent('2027');
  });

  it('folds the completed cycles past six and shows them on request', async () => {
    feed.rows = [
      cycle(30, { started_at: '2027-03-21T23:00:00Z' }),
      ...[1, 2, 3, 4, 5, 6, 7, 8].map(done),
    ];
    render(<Screen />);
    expect(screen.getAllByTestId(/^cycle-card-/)).toHaveLength(1 + 6);
    await userEvent.click(screen.getByRole('button', { name: 'Show 2 more cycles' }));
    expect(screen.getAllByTestId(/^cycle-card-/)).toHaveLength(1 + 8);
    await userEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.getAllByTestId(/^cycle-card-/)).toHaveLength(1 + 6);
  });

  it('a card opens its cycle by number', async () => {
    render(<Screen />);
    await userEvent.click(within(screen.getByTestId('cycle-card-4')).getByRole('link'));
    expect(nav.navigate).toHaveBeenCalledWith('/teams/ENG/cycles/4');
  });

  it('says so when the team has no cycle yet', () => {
    feed.rows = [];
    render(<Screen />);
    expect(screen.getByText('No cycles yet')).toBeVisible();
  });

  it('EN and IT strings', () => {
    const { unmount } = render(<Screen />);
    expect(screen.getByRole('heading', { name: 'Active' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Upcoming' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Completed' })).toBeVisible();
    unmount();
    render(<Screen locale="it" />);
    expect(screen.getByRole('heading', { name: 'Attivo' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'In arrivo' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Conclusi' })).toBeVisible();
    expect(screen.getByTestId('cycle-card-3')).toHaveTextContent('40% dei punti completato');
  });

  it('a guest reads the list too', () => {
    render(<Screen as="guest" />);
    expect(screen.getByTestId('cycle-card-3')).toBeVisible();
  });
});
