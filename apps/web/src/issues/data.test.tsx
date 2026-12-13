// @vitest-environment jsdom
import { createCollection } from '@tanstack/react-db';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SyncedIssue,
  SyncedIssueLabel,
  SyncedLabel,
  SyncedMember,
  SyncedWorkflowState,
} from '../sync/collections.ts';
import type { OutboxWrite } from '../sync/outbox.ts';

function local<T extends object>(rows: T[], key: (row: T) => string) {
  return createCollection<T>({
    getKey: key,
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

const store: Record<string, ReturnType<typeof local<never>>> = {};
let pending: OutboxWrite[] = [];
let askedFor: string[] = [];
const listeners = new Set<() => void>();

vi.mock('../sync/shapes.ts', () => ({
  useShape: (key: { kind: string }) => store[key.kind],
}));
vi.mock('../sync/snapshot-hooks.ts', () => ({
  useSnapshot: (key: { kind: string }) => store[key.kind],
  useSnapshots: (keys: { kind: string }[]) =>
    keys.map((key) => {
      askedFor.push(key.kind);
      return store[key.kind];
    }),
  useIssuesFeed: () => {},
}));
vi.mock('../sync/outbox.ts', () => ({
  outbox: {
    pendingWrites: async () => pending,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
}));

const { useIssueRows, useTeamData } = await import('./data.ts');
const { settlingCreates } = await import('./model/pending.ts');

const WS = 'w1';
const state = (id: string, position: number): SyncedWorkflowState => ({
  id,
  workspace_id: WS,
  team_id: 't1',
  name: id,
  type: 'started',
  position,
  color: '#000000',
  archived_at: null,
});
const label = (id: string, extra: Partial<SyncedLabel> = {}): SyncedLabel => ({
  id,
  workspace_id: WS,
  team_id: 't1',
  parent_id: null,
  name: id,
  color: '#000000',
  is_group: false,
  archived_at: null,
  created_at: '2025-01-01T00:00:00Z',
  ...extra,
});
const member = (
  id: string,
  deactivated = false,
  kind: SyncedMember['kind'] = 'person',
): SyncedMember => ({
  id,
  workspace_id: WS,
  name: id,
  handle: id,
  role: kind === 'service' ? 'guest' : 'member',
  kind,
  locale: 'en',
  deactivated_at: deactivated ? '2026-01-01T00:00:00Z' : null,
  created_at: '2025-01-01T00:00:00Z',
});
const issue = (id: string, number: number): SyncedIssue => ({
  id,
  workspace_id: WS,
  team_id: 't1',
  number,
  title: id,
  state_id: 's1',
  priority: 0,
  assignee_id: null,
  creator_id: 'm1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  archived_at: null,
  estimate: null,
  due_date: null,
  parent_id: null,
  sort_order: 0,
  started_at: null,
  completed_at: null,
  canceled_at: null,
  cycle_id: null,
  project_id: null,
  project_milestone_id: null,
});
const team = { id: 't1', workspace_id: WS, key: 'ENG', name: 'Engineering', private: false };
const teamRow = (extra: Record<string, unknown> = {}) => ({
  ...team,
  cycles_enabled: true,
  triage_enabled: false,
  estimate_scale: 'exponential',
  ...extra,
});
const cycleRow = (id: string, number: number) => ({
  id,
  workspace_id: WS,
  team_id: 't1',
  number,
  name: null,
  starts_at: '2027-01-04T00:00:00Z',
  ends_at: '2027-01-18T00:00:00Z',
  started_at: null,
  completed_at: null,
});

function Probe() {
  const data = useTeamData(WS, 't1');
  return (
    <p data-testid="data">
      {JSON.stringify({
        states: data.states.map((s) => s.id),
        labels: data.labels.map((l) => l.id),
        members: data.members.map((m) => m.id),
        ready: data.ready,
        archivedLabelKnown: data.labelsById.has('old'),
        deactivatedKnown: data.membersById.has('gone'),
        serviceKnown: data.membersById.get('svc')?.name ?? null,
        cycles: data.cycles?.map((c) => c.id) ?? null,
        scale: data.estimateScales?.get('t1') ?? null,
      })}
    </p>
  );
}

function Rows() {
  const { rows, ready } = useIssueRows(WS, team);
  return (
    <p data-testid="rows">
      {JSON.stringify({ ready, rows: rows.map((r) => [r.identifier, r.labelIds]) })}
    </p>
  );
}

function RowsWithQueue() {
  const data = useTeamData(WS, 't1');
  const { rows } = useIssueRows(WS, team, { meId: 'm1', states: data.states });
  return (
    <p data-testid="queued-rows">
      {JSON.stringify(rows.map((r) => [r.identifier, r.issue.title, r.pending]))}
    </p>
  );
}

const queuedCreate = (key: string, title: string): OutboxWrite => ({
  workspaceId: WS,
  teamId: 't1',
  method: 'POST',
  path: `/api/w/${WS}/issues`,
  body: { teamId: 't1', title, stateId: 's1' },
  idempotencyKey: key,
  meta: { kind: 'issue.create', teamId: 't1', draft: { teamId: 't1', title, stateId: 's1' } },
});

beforeEach(() => {
  pending = [];
  askedFor = [];
  listeners.clear();
  store.workflowStates = local([state('s2', 2), state('s1', 1)], (r) => r.id) as never;
  store.labels = local(
    [
      label('g', { is_group: true }),
      label('c1', { parent_id: 'g' }),
      label('empty', { is_group: true }),
      label('old', { archived_at: '2026-01-01T00:00:00Z' }),
    ],
    (r) => r.id,
  ) as never;
  store.workspaceLabels = local([label('ws', { team_id: null })], (r) => r.id) as never;
  store.members = local(
    [member('m1'), member('gone', true), member('svc', false, 'service')],
    (r) => r.id,
  ) as never;
  store.teams = local([teamRow()], (r) => r.id) as never;
  store.cycles = local([cycleRow('cy1', 1), cycleRow('cy2', 2)], (r) => r.id) as never;
  store.issues = local([issue('i1', 1), issue('i2', 2)], (r) => r.id) as never;
  store.issueLabels = local(
    [{ workspace_id: WS, team_id: 't1', issue_id: 'i1', label_id: 'c1' }] as SyncedIssueLabel[],
    (r) => `${r.issue_id}:${r.label_id}`,
  ) as never;
});

const read = (id: string) => JSON.parse(screen.getByTestId(id).textContent ?? '{}');

describe('useTeamData', () => {
  it('gives states in workflow order, usable labels of the team and the workspace, and active members', async () => {
    render(<Probe />);
    await act(async () => {});
    const data = read('data');
    expect(data.states).toEqual(['s1', 's2']);
    // Archived labels and groups without a label are left out; a group with a child stays.
    expect(data.labels.sort()).toEqual(['c1', 'g', 'ws']);
    expect(data.members).toEqual(['m1']);
    expect(data.ready).toBe(true);
    // They stay known by id, so a chip or a name of what was archived or deactivated can still be drawn.
    expect(data.archivedLabelKnown).toBe(true);
    expect(data.deactivatedKnown).toBe(true);
  });

  it('leaves a service account out of the people pickers but still names it, so what it created shows who made it', async () => {
    render(<Probe />);
    await act(async () => {});
    const data = read('data');
    expect(data.members).not.toContain('svc');
    expect(data.serviceKnown).toBe('svc');
  });
});

describe('useTeamData and the planning of a team', () => {
  it('a team with cycles on gets its cycles, and the estimate scale of the team', async () => {
    render(<Probe />);
    await act(async () => {});
    expect(read('data').cycles).toEqual(['cy1', 'cy2']);
    expect(read('data').scale).toBe('exponential');
    expect(askedFor).toContain('cycles');
  });

  it('a team with cycles off gets no cycles at all, so no screen offers a cycle', async () => {
    store.teams = local([teamRow({ cycles_enabled: false })], (r) => r.id) as never;
    render(<Probe />);
    await act(async () => {});
    expect(read('data').cycles).toBeNull();
    // Nothing is asked of the server for them: no request, no connection.
    expect(askedFor).not.toContain('cycles');
  });
});

describe('useIssueRows', () => {
  it('builds rows with identifiers and label ids', async () => {
    render(<Rows />);
    await act(async () => {});
    const data = read('rows');
    expect(data.ready).toBe(true);
    expect(data.rows).toEqual([
      ['ENG-1', ['c1']],
      ['ENG-2', []],
    ]);
  });

  it('a queued label edit shows before the server answers, and goes when the write is over', async () => {
    pending = [
      {
        workspaceId: WS,
        teamId: 't1',
        method: 'PATCH',
        path: `/api/w/${WS}/issues/i2`,
        body: { addLabelIds: ['ws'] },
        idempotencyKey: 'k1',
      },
    ];
    render(<Rows />);
    await act(async () => {});
    expect(read('rows').rows).toEqual([
      ['ENG-1', ['c1']],
      ['ENG-2', ['ws']],
    ]);
    // The write was sent and its record is gone: the outbox tells the screens.
    pending = [];
    await act(async () => {
      for (const listener of [...listeners]) listener();
    });
    expect(read('rows').rows).toEqual([
      ['ENG-1', ['c1']],
      ['ENG-2', []],
    ]);
  });
});

describe('useIssueRows with a queue', () => {
  it('lists a queued create as a waiting row with no number, after the real rows', async () => {
    pending = [queuedCreate('k1', 'Offline A')];
    render(<RowsWithQueue />);
    await act(async () => {});

    const rows = JSON.parse(screen.getByTestId('queued-rows').textContent ?? '[]');
    expect(rows).toEqual([
      ['ENG-1', 'i1', false],
      ['ENG-2', 'i2', false],
      ['', 'Offline A', true],
    ]);
  });

  it('a create that was sent stays listed until the shape has it, so it never blinks out', async () => {
    const write = queuedCreate('k2', 'Sent');
    settlingCreates.add(write);
    pending = [];
    render(<RowsWithQueue />);
    await act(async () => {});
    expect(JSON.parse(screen.getByTestId('queued-rows').textContent ?? '[]').at(-1)).toEqual([
      '',
      'Sent',
      true,
    ]);

    await act(async () => settlingCreates.done('k2'));

    expect(JSON.parse(screen.getByTestId('queued-rows').textContent ?? '[]')).toHaveLength(2);
  });

  it('a create that is both queued and settling is one row', async () => {
    const write = queuedCreate('k3', 'Both');
    settlingCreates.add(write);
    pending = [write];
    render(<RowsWithQueue />);
    await act(async () => {});

    const rows = JSON.parse(screen.getByTestId('queued-rows').textContent ?? '[]');
    expect(rows.filter((row: unknown[]) => row[1] === 'Both')).toHaveLength(1);
    await act(async () => settlingCreates.done('k3'));
  });
});
