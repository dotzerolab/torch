// @vitest-environment jsdom
import { createCollection } from '@tanstack/react-db';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { CycleStats } from '@torch/shared/planning/cycle-stats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncedCycle, SyncedTeam } from '../sync/collections.ts';
import { isSnapshotKind, MAX_LIVE_SHAPES } from '../sync/registry.ts';

const cycle = (n: number, extra: Partial<SyncedCycle> = {}): SyncedCycle => ({
  id: `c${n}`,
  workspace_id: 'w1',
  team_id: 't1',
  number: n,
  name: null,
  starts_at: `2027-03-${String(10 + n).padStart(2, '0')}T00:00:00Z`,
  ends_at: `2027-03-${String(11 + n).padStart(2, '0')}T00:00:00Z`,
  started_at: null,
  completed_at: null,
  ...extra,
});

function local(rows: SyncedCycle[]) {
  return createCollection<SyncedCycle>({
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin();
        for (const row of rows) write({ type: 'insert', value: row });
        commit();
        markReady();
      },
    },
  });
}

const asked: { kind: string }[] = [];
let rows: SyncedCycle[] = [];
const request = vi.hoisted(() => vi.fn());
vi.mock('../sync/snapshot-hooks.ts', () => ({
  useSnapshot: (key: { kind: string }) => {
    asked.push(key);
    return store.current;
  },
  refresher: { request },
}));
const store: { current: ReturnType<typeof local> } = { current: undefined as never };

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../api.ts', async (original) => ({
  ...(await original<typeof import('../api.ts')>()),
  apiFetch,
}));

const { COMPLETED_VISIBLE, formatCycleDay, percentDone, splitCycles, useCycles } = await import(
  './useCycles.ts'
);

const TEAM: SyncedTeam = {
  id: 't1',
  workspace_id: 'w1',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  cycles_enabled: true,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
};

const stats = (extra: Partial<CycleStats> = {}): CycleStats => ({
  cycleId: 'c3',
  unit: 'points',
  days: [
    { day: '2027-03-13', scope: 10, completed: 4, scopeCount: 5, completedCount: 1 },
    { day: '2027-03-14', scope: 10, completed: 5, scopeCount: 5, completedCount: 2 },
  ],
  summary: {
    scopeAtStart: 10,
    added: 0,
    removed: 0,
    completed: 5,
    rolledOverIn: 0,
    rolledOverOut: 0,
    remaining: 5,
  },
  byState: [],
  ...extra,
});

describe('splitCycles', () => {
  it('puts the active cycle first, the upcoming by start and the completed latest first', () => {
    const groups = splitCycles([
      cycle(1, { started_at: '2027-03-11T00:00:00Z', completed_at: '2027-03-12T00:00:00Z' }),
      cycle(2, { started_at: '2027-03-12T00:00:00Z', completed_at: '2027-03-13T00:00:00Z' }),
      cycle(3, { started_at: '2027-03-13T00:00:00Z' }),
      cycle(5),
      cycle(4),
    ]);
    expect(groups.active?.number).toBe(3);
    expect(groups.upcoming.map((c) => c.number)).toEqual([4, 5]);
    expect(groups.completed.map((c) => c.number)).toEqual([2, 1]);
  });

  it('shows six completed cycles before the rest is folded away', () => {
    expect(COMPLETED_VISIBLE).toBe(6);
  });
});

describe('percentDone', () => {
  it('counts points when the cycle is estimated and issues when it is not', () => {
    expect(percentDone(stats())).toBe(50);
    expect(percentDone(stats({ unit: 'count' }))).toBe(40);
  });

  it('is 0 for an empty cycle or one with no day yet', () => {
    expect(percentDone(stats({ days: [] }))).toBe(0);
    expect(
      percentDone(
        stats({
          days: [{ day: '2027-03-13', scope: 0, completed: 0, scopeCount: 0, completedCount: 0 }],
        }),
      ),
    ).toBe(0);
  });
});

describe('formatCycleDay', () => {
  it('names the day in the team zone, not the viewer’s', () => {
    // Monday 00:00 in Rome is still Sunday afternoon in Los Angeles.
    const instant = '2027-03-21T23:00:00Z';
    expect(formatCycleDay(instant, 'Europe/Rome', 'en')).toBe('Mar 22, 2027');
    expect(formatCycleDay(instant, 'America/Los_Angeles', 'en')).toBe('Mar 21, 2027');
  });
});

function Probe() {
  const state = useCycles('w1', TEAM);
  return (
    <p data-testid="out">
      {state.ready ? 'ready' : 'loading'}|{state.groups.active?.number ?? '-'}|{state.zone ?? '-'}|
      {state.stats ? percentDone(state.stats) : '-'}
    </p>
  );
}

beforeEach(() => {
  asked.length = 0;
  request.mockClear();
  apiFetch.mockReset();
  rows = [
    cycle(3, { started_at: '2027-03-13T00:00:00Z' }),
    cycle(4),
    cycle(2, { started_at: '2027-03-12T00:00:00Z', completed_at: '2027-03-13T00:00:00Z' }),
  ];
  store.current = local(rows);
  apiFetch.mockImplementation(async (path: string) => {
    if (path.endsWith('/settings')) return { settings: { timezone: 'Europe/Rome' } };
    if (path.endsWith('/cycles/c3')) return { cycle: {}, stats: stats() };
    throw new Error(`unexpected ${path}`);
  });
});
afterEach(cleanup);

describe('useCycles', () => {
  it('reads the zone and the stats of the active cycle only, one request each', async () => {
    render(<Probe />);
    await waitFor(() =>
      expect(screen.getByTestId('out')).toHaveTextContent('ready|3|Europe/Rome|50'),
    );
    const paths = apiFetch.mock.calls.map((call) => call[0]);
    expect(paths.filter((path) => path.includes('/cycles/'))).toEqual(['/api/w/w1/cycles/c3']);
    expect(paths.filter((path) => path.endsWith('/settings'))).toHaveLength(1);
  });

  it('asks for no stats when no cycle is active', async () => {
    store.current = local([cycle(4)]);
    render(<Probe />);
    await waitFor(() =>
      expect(screen.getByTestId('out')).toHaveTextContent('ready|-|Europe/Rome|-'),
    );
    expect(apiFetch.mock.calls.some((call) => String(call[0]).includes('/cycles/'))).toBe(false);
  });

  it('reads the cycles again when the screen opens, whatever the age of the last read', async () => {
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('out')).toHaveTextContent('ready'));
    expect(request).toHaveBeenCalledWith(
      { kind: 'cycles', workspaceId: 'w1', teamId: 't1' },
      { now: true },
    );
  });

  it('no live shape added: the screen reads the cycles snapshot and nothing else', async () => {
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('out')).toHaveTextContent('ready'));
    expect(asked.length).toBeGreaterThan(0);
    for (const key of asked) expect(isSnapshotKind(key.kind), key.kind).toBe(true);
    expect(MAX_LIVE_SHAPES).toBe(4);
  });
});
