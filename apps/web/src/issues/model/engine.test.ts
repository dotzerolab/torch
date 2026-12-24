import { DEFAULT_DISPLAY, type ViewDisplay, type ViewFilter } from '@torch/shared/views';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SyncedIssue, SyncedWorkflowState } from '../../sync/collections.ts';
import { buildSections, type IssueRow, matchesFilter, type ViewContext } from './engine.ts';

const ME = '00000000-0000-4000-8000-00000000000a';
const ANA = '00000000-0000-4000-8000-0000000000a1';
const BOB = '00000000-0000-4000-8000-0000000000b2';
const TEAM = '00000000-0000-4000-8000-0000000000e1';
const L1 = '00000000-0000-4000-8000-0000000000c1';
const L2 = '00000000-0000-4000-8000-0000000000c2';

const state = (id: string, type: string, position: number, name = id): SyncedWorkflowState => ({
  id,
  workspace_id: 'w',
  team_id: TEAM,
  name,
  type,
  position,
  color: '#888888',
  archived_at: null,
});
// Positions are not in type order on purpose: grouping follows `position`.
const STATES = [
  state('s-done', 'completed', 4),
  state('s-todo', 'unstarted', 2),
  state('s-back', 'backlog', 1),
  state('s-doing', 'started', 3),
  state('s-cancel', 'canceled', 5),
];

const ctx = (extra: Partial<ViewContext> = {}): ViewContext => ({
  meId: ME,
  today: '2026-11-26',
  states: new Map(STATES.map((s) => [s.id, s])),
  ...extra,
});

let counter = 0;
function row(
  overrides: Partial<SyncedIssue> = {},
  labelIds: string[] = [],
  pending = false,
): IssueRow {
  counter += 1;
  const issue: SyncedIssue = {
    id: `i${counter}`,
    workspace_id: 'w',
    team_id: TEAM,
    number: counter,
    title: `Issue ${counter}`,
    state_id: 's-todo',
    priority: 0,
    assignee_id: null,
    creator_id: ME,
    created_at: '2026-11-01T10:00:00.000Z',
    updated_at: '2026-11-01T10:00:00.000Z',
    archived_at: null,
    estimate: null,
    due_date: null,
    parent_id: null,
    sort_order: counter,
    started_at: null,
    completed_at: null,
    canceled_at: null,
    cycle_id: null,
    project_id: null,
    project_milestone_id: null,
    ...overrides,
  };
  return { id: issue.id, issue, identifier: `ENG-${issue.number}`, labelIds, pending };
}

const display = (overrides: Partial<ViewDisplay> = {}): ViewDisplay => ({
  ...DEFAULT_DISPLAY,
  group: 'none',
  ...overrides,
});
const ids = (rows: IssueRow[]) => rows.map((r) => r.id);
const flat = (sections: ReturnType<typeof buildSections>) => sections.flatMap((s) => ids(s.rows));
const build = (rows: IssueRow[], filter: ViewFilter = {}, d: Partial<ViewDisplay> = {}) =>
  buildSections(rows, filter, display(d), ctx());

afterEach(() => {
  vi.useRealTimers();
  counter = 0;
});

// The cases of each filter key moved with the matcher to packages/shared/src/views-match.test.ts. What stays here is
// the web's side of it: its context is made of the synced states, and the engine applies the filter to a list.
describe('filters', () => {
  it('the engine keeps the rows the shared matcher accepts', () => {
    const mine = row({ assignee_id: ME });
    const theirs = row({ assignee_id: ANA });
    expect(flat(build([mine, theirs], { assignee: ['me'] }))).toEqual([mine.id]);
    expect(matchesFilter(mine, { assignee: ['me'] }, ctx())).toBe(true);
    expect(matchesFilter(theirs, { assignee: ['me'] }, ctx())).toBe(false);
    expect(matchesFilter(mine, { stateType: ['unstarted'] }, ctx())).toBe(true);
  });

  it('an issue whose state this person cannot read is still listed, and matches no state or type', () => {
    const orphan = row({ state_id: 's-unknown' });
    expect(flat(build([orphan]))).toEqual([orphan.id]);
    expect(flat(build([orphan], { stateType: ['unstarted'] }))).toEqual([]);
  });
});

describe('order', () => {
  it('manual order follows sort_order, then the number', () => {
    const a = row({ sort_order: 2 });
    const b = row({ sort_order: 1 });
    const c = row({ sort_order: 1 });
    expect(flat(build([a, b, c]))).toEqual([b.id, c.id, a.id]);
    // Reversed, equal values still go by number.
    expect(flat(build([a, b, c], {}, { direction: 'desc' }))).toEqual([a.id, b.id, c.id]);
  });

  it('priority order puts none last: urgent, high, medium, low, none', () => {
    const none = row({ priority: 0 });
    const low = row({ priority: 4 });
    const urgent = row({ priority: 1 });
    const medium = row({ priority: 3 });
    const high = row({ priority: 2 });
    const rows = [none, low, urgent, medium, high];
    expect(flat(build(rows, {}, { order: 'priority' }))).toEqual([
      urgent.id,
      high.id,
      medium.id,
      low.id,
      none.id,
    ]);
    // Reversed, "none" still comes last: an issue without a priority is never the most urgent.
    expect(flat(build(rows, {}, { order: 'priority', direction: 'desc' }))).toEqual([
      low.id,
      medium.id,
      high.id,
      urgent.id,
      none.id,
    ]);
  });

  it('due date and estimate put the missing value last, both ways; ties go by number', () => {
    const a = row({ due_date: '2026-12-02', estimate: 5 });
    const b = row({ due_date: null, estimate: null });
    const c = row({ due_date: '2026-12-01', estimate: 2 });
    const d = row({ due_date: '2026-12-02', estimate: 5 });
    expect(flat(build([a, b, c, d], {}, { order: 'due' }))).toEqual([c.id, a.id, d.id, b.id]);
    expect(flat(build([a, b, c, d], {}, { order: 'due', direction: 'desc' }))).toEqual([
      a.id,
      d.id,
      c.id,
      b.id,
    ]);
    expect(flat(build([a, b, c, d], {}, { order: 'estimate' }))).toEqual([c.id, a.id, d.id, b.id]);
  });

  it('title, created and updated', () => {
    const a = row({
      title: 'banana',
      created_at: '2026-11-03T00:00:00Z',
      updated_at: '2026-11-05T00:00:00Z',
    });
    const b = row({
      title: 'Apple',
      created_at: '2026-11-02T00:00:00Z',
      updated_at: '2026-11-09T00:00:00Z',
    });
    const c = row({
      title: 'cherry',
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-07T00:00:00Z',
    });
    expect(flat(build([a, b, c], {}, { order: 'title' }))).toEqual([b.id, a.id, c.id]);
    expect(flat(build([a, b, c], {}, { order: 'created' }))).toEqual([c.id, b.id, a.id]);
    expect(flat(build([a, b, c], {}, { order: 'updated', direction: 'desc' }))).toEqual([
      b.id,
      c.id,
      a.id,
    ]);
  });
});

describe('groups', () => {
  it('group follows workflow position, not alphabet or type', () => {
    const rows = STATES.map((s) => row({ state_id: s.id }));
    expect(buildSections(rows, {}, display({ group: 'state' }), ctx()).map((s) => s.id)).toEqual([
      's-back',
      's-todo',
      's-doing',
      's-done',
      's-cancel',
    ]);
  });

  it('stateType groups follow the type order', () => {
    const rows = [
      row({ state_id: 's-cancel' }),
      row({ state_id: 's-done' }),
      row({ state_id: 's-doing' }),
      row({ state_id: 's-back' }),
    ];
    const sections = buildSections(rows, {}, display({ group: 'stateType' }), ctx());
    expect(sections.map((s) => s.id)).toEqual(['backlog', 'started', 'completed', 'canceled']);
  });

  it('empty groups are hidden unless asked', () => {
    const rows = [row({ state_id: 's-todo' })];
    const hidden = buildSections(rows, {}, display({ group: 'state' }), ctx());
    expect(hidden.map((s) => s.id)).toEqual(['s-todo']);
    const shown = buildSections(
      rows,
      {},
      display({ group: 'state', showEmptyGroups: true }),
      ctx(),
    );
    expect(shown.map((s) => s.id)).toEqual(['s-back', 's-todo', 's-doing', 's-done', 's-cancel']);
    expect(shown.find((s) => s.id === 's-back')?.rows).toEqual([]);
    const types = buildSections(
      rows,
      {},
      display({ group: 'stateType', showEmptyGroups: true }),
      ctx(),
    );
    expect(types.map((s) => s.id)).toEqual([
      'triage',
      'backlog',
      'unstarted',
      'started',
      'completed',
      'canceled',
    ]);
  });

  it('an archived state shows only while it still holds issues', () => {
    const archived = { ...state('s-old', 'backlog', 0), archived_at: '2026-01-01T00:00:00Z' };
    const withOld = ctx({ states: new Map([...STATES, archived].map((s) => [s.id, s])) });
    const d = display({ group: 'state', showEmptyGroups: true });
    expect(buildSections([], {}, d, withOld).map((s) => s.id)).not.toContain('s-old');
    expect(buildSections([row({ state_id: 's-old' })], {}, d, withOld).map((s) => s.id)).toContain(
      's-old',
    );
  });

  it('a state this person cannot read gets its own group after the known ones', () => {
    const rows = [row({ state_id: 's-unknown' }), row({ state_id: 's-todo' })];
    const sections = buildSections(rows, {}, display({ group: 'state' }), ctx());
    expect(sections.map((s) => s.id)).toEqual(['s-todo', 's-unknown']);
  });

  it('priority groups run urgent to none', () => {
    const rows = [row({ priority: 0 }), row({ priority: 2 }), row({ priority: 1 })];
    const sections = buildSections(rows, {}, display({ group: 'priority' }), ctx());
    expect(sections.map((s) => s.id)).toEqual(['1', '2', '0']);
  });

  it('assignee groups sort by name, and unassigned comes last', () => {
    const names = new Map([
      [ANA, 'Ana'],
      [BOB, 'Bob'],
      [ME, 'Me'],
    ]);
    const rows = [row({ assignee_id: null }), row({ assignee_id: BOB }), row({ assignee_id: ANA })];
    const sections = buildSections(rows, {}, display({ group: 'assignee' }), ctx({ names }));
    expect(sections.map((s) => s.id)).toEqual([ANA, BOB, null]);
  });

  it('team groups sort by name', () => {
    const names = new Map([
      ['t-b', 'Billing'],
      ['t-a', 'Apps'],
    ]);
    const rows = [row({ team_id: 't-b' }), row({ team_id: 't-a' })];
    const sections = buildSections(rows, {}, display({ group: 'team' }), ctx({ names }));
    expect(sections.map((s) => s.id)).toEqual(['t-a', 't-b']);
  });

  it('no grouping is one section, and none when there is nothing to show', () => {
    expect(build([row(), row()])).toHaveLength(1);
    expect(build([])).toEqual([]);
  });

  it('every section has a distinct key', () => {
    const rows = STATES.map((s) => row({ state_id: s.id }));
    const keys = buildSections(rows, {}, display({ group: 'state' }), ctx()).map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('what a list leaves out', () => {
  it('sub-issues are hidden when their parent is in the list', () => {
    const parent = row();
    const child = row({ parent_id: parent.id });
    const orphan = row({ parent_id: 'not-in-the-list' });
    const rows = [parent, child, orphan];
    expect(flat(build(rows, {}, { subIssues: false }))).toEqual([parent.id, orphan.id]);
    expect(flat(build(rows, {}, { subIssues: true }))).toEqual(ids(rows));
  });

  it('archived issues show only when asked', () => {
    const open = row();
    const archived = row({ archived_at: '2026-11-10T00:00:00Z' });
    expect(flat(build([open, archived]))).toEqual([open.id]);
    expect(flat(build([open, archived], {}, { showArchived: true }))).toEqual([
      open.id,
      archived.id,
    ]);
  });
});

describe('size', () => {
  it('10k rows build under 150 ms (3 filters, grouped, sorted)', () => {
    const rows: IssueRow[] = [];
    for (let i = 0; i < 10_000; i += 1) {
      rows.push(
        row(
          {
            state_id: STATES[i % STATES.length]?.id ?? 's-todo',
            priority: i % 5,
            assignee_id: i % 3 === 0 ? ANA : i % 3 === 1 ? BOB : null,
            sort_order: (i * 7919) % 10_000,
            due_date: i % 4 === 0 ? '2026-11-20' : null,
          },
          i % 2 === 0 ? [L1] : [L2],
        ),
      );
    }
    const filter: ViewFilter = {
      assignee: [ANA, BOB],
      priority: [1, 2, 3],
      label: [L1, L2],
      text: 'issue',
    };
    const d = display({ group: 'state', order: 'priority' });
    buildSections(rows, filter, d, ctx());
    const started = performance.now();
    const sections = buildSections(rows, filter, d, ctx());
    const elapsed = performance.now() - started;
    expect(sections.flatMap((s) => s.rows).length).toBeGreaterThan(1000);
    expect(elapsed).toBeLessThan(150);
  });
});

describe('cycle, project and milestone', () => {
  const C_ACTIVE = '00000000-0000-4000-8000-0000000000d1';
  const C_NEXT = '00000000-0000-4000-8000-0000000000d2';
  const C_LATER = '00000000-0000-4000-8000-0000000000d3';
  const C_OLD = '00000000-0000-4000-8000-0000000000d0';
  const P1 = '00000000-0000-4000-8000-0000000000f1';
  const cycles = new Map(
    [
      [C_NEXT, 2, '2027-01-18T00:00:00Z', null, null],
      [C_ACTIVE, 1, '2027-01-04T00:00:00Z', '2027-01-04T00:00:00Z', null],
      [C_LATER, 3, '2027-02-01T00:00:00Z', null, null],
      [C_OLD, 0, '2026-12-21T00:00:00Z', '2026-12-21T00:00:00Z', '2027-01-04T00:00:00Z'],
    ].map(([id, number, starts_at, started_at, completed_at]) => [
      id as string,
      {
        id: id as string,
        number: number as number,
        name: null,
        starts_at: starts_at as string,
        started_at: started_at as string | null,
        completed_at: completed_at as string | null,
      },
    ]),
  );

  it('group by cycle orders upcoming after active, completed last, and "no cycle" at the very end', () => {
    const rows = [
      row({ cycle_id: C_LATER }),
      row({ cycle_id: null }),
      row({ cycle_id: C_OLD }),
      row({ cycle_id: C_NEXT }),
      row({ cycle_id: C_ACTIVE }),
    ];
    const sections = buildSections(rows, {}, display({ group: 'cycle' }), ctx({ cycles }));
    expect(sections.map((s) => s.id)).toEqual([C_ACTIVE, C_NEXT, C_LATER, C_OLD, null]);
  });

  it('group by project puts the issues without one last', () => {
    const rows = [row(), row({ project_id: P1 })];
    const sections = build(rows, {}, { group: 'project' });
    expect(sections.map((s) => s.id)).toEqual([P1, null]);
  });
});
