import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ViewFilter } from './views.ts';
import { addDays, type MatchContext, type MatchRow, matchesFilter } from './views-match.ts';

// The filter tests of the web view engine, moved here with the matcher: same cases, same expectations. The row is the
// plain shape the matcher reads (`MatchRow`), not the synced type of the web.
const ME = '00000000-0000-4000-8000-00000000000a';
const ANA = '00000000-0000-4000-8000-0000000000a1';
const BOB = '00000000-0000-4000-8000-0000000000b2';
const GONE = '00000000-0000-4000-8000-0000000000ff';
const L1 = '00000000-0000-4000-8000-0000000000c1';
const L2 = '00000000-0000-4000-8000-0000000000c2';

const TYPES: Record<string, string> = {
  's-done': 'completed',
  's-todo': 'unstarted',
  's-back': 'backlog',
  's-doing': 'started',
  's-cancel': 'canceled',
};

const ctx = (): MatchContext => ({
  meId: ME,
  today: '2026-11-26',
  stateTypeOf: (id) => TYPES[id],
});

type TestRow = MatchRow & { id: string };
type Issue = MatchRow['issue'];

let counter = 0;
function row(overrides: Partial<Issue> = {}, labelIds: string[] = []): TestRow {
  counter += 1;
  const issue: Issue = {
    title: `Issue ${counter}`,
    state_id: 's-todo',
    priority: 0,
    assignee_id: null,
    creator_id: ME,
    due_date: null,
    cycle_id: null,
    project_id: null,
    project_milestone_id: null,
    ...overrides,
  };
  return { id: `i${counter}`, issue, identifier: `ENG-${counter}`, labelIds };
}

const ids = (rows: TestRow[]) => rows.map((r) => r.id);
const flat = (rows: TestRow[]) => ids(rows);
const build = (rows: TestRow[], filter: ViewFilter = {}) =>
  rows.filter((r) => matchesFilter(r, filter, ctx()));

afterEach(() => {
  vi.useRealTimers();
  counter = 0;
});

describe('filters', () => {
  it('or within a field, and across fields', () => {
    const a = row({ assignee_id: ANA, priority: 1 });
    const b = row({ assignee_id: BOB, priority: 1 });
    const c = row({ assignee_id: ANA, priority: 3 });
    const d = row({ assignee_id: BOB, priority: 3 });
    const rows = [a, b, c, d];
    expect(flat(build(rows, { assignee: [ANA, BOB] }))).toEqual(ids(rows));
    expect(flat(build(rows, { assignee: [ANA, BOB], priority: [1] }))).toEqual([a.id, b.id]);
    expect(flat(build(rows, { assignee: [ANA], priority: [1, 3] }))).toEqual([a.id, c.id]);
    expect(flat(build(rows, { assignee: [ANA], priority: [2] }))).toEqual([]);
  });

  it('me and none resolve', () => {
    const mine = row({ assignee_id: ME, creator_id: ANA });
    const free = row({ assignee_id: null, creator_id: ME });
    const theirs = row({ assignee_id: ANA, creator_id: BOB });
    const rows = [mine, free, theirs];
    expect(flat(build(rows, { assignee: ['me'] }))).toEqual([mine.id]);
    expect(flat(build(rows, { assignee: ['none'] }))).toEqual([free.id]);
    expect(flat(build(rows, { assignee: ['none', 'me'] }))).toEqual([mine.id, free.id]);
    expect(flat(build(rows, { creator: ['me'] }))).toEqual([free.id]);
  });

  it('overdue uses today, not the clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    const yesterday = row({ due_date: '2026-11-25' });
    const today = row({ due_date: '2026-11-26' });
    const later = row({ due_date: '2026-12-01' });
    const none = row({ due_date: null });
    const rows = [yesterday, today, later, none];
    expect(flat(build(rows, { due: ['overdue'] }))).toEqual([yesterday.id]);
    expect(flat(build(rows, { due: ['none'] }))).toEqual([none.id]);
    // The next seven days, today included; what is already late is not "this week".
    expect(flat(build(rows, { due: ['week'] }))).toEqual([today.id, later.id]);
    expect(flat(build(rows, { due: ['overdue', 'none'] }))).toEqual([yesterday.id, none.id]);
  });

  it('a finished or cancelled issue is not overdue', () => {
    const late = row({ due_date: '2026-11-01' });
    const done = row({ due_date: '2026-11-01', state_id: 's-done' });
    const cancelled = row({ due_date: '2026-11-01', state_id: 's-cancel' });
    expect(flat(build([late, done, cancelled], { due: ['overdue'] }))).toEqual([late.id]);
  });

  it('state, state type and label', () => {
    const a = row({ state_id: 's-back' }, [L1]);
    const b = row({ state_id: 's-doing' }, [L2]);
    const c = row({ state_id: 's-done' }, [L1, L2]);
    const d = row({ state_id: 's-done' }, []);
    const rows = [a, b, c, d];
    expect(flat(build(rows, { state: ['s-back', 's-doing'] }))).toEqual([a.id, b.id]);
    expect(flat(build(rows, { stateType: ['completed'] }))).toEqual([c.id, d.id]);
    expect(flat(build(rows, { label: [L1] }))).toEqual([a.id, c.id]);
    expect(flat(build(rows, { label: [L1, L2], stateType: ['completed'] }))).toEqual([c.id]);
  });

  it('text matches the title or the identifier, ignoring case', () => {
    const a = row({ title: 'Fix the Login page' });
    const b = row({ title: 'Billing' });
    const rows = [a, b];
    expect(flat(build(rows, { text: 'login' }))).toEqual([a.id]);
    expect(flat(build(rows, { text: 'LOGIN PAGE' }))).toEqual([a.id]);
    expect(flat(build(rows, { text: 'eng-2' }))).toEqual([b.id]);
    expect(flat(build(rows, { text: '   ' }))).toEqual(ids(rows));
  });

  it('unknown ids match nothing and do not throw', () => {
    const rows = [row({ assignee_id: ANA }, [L1]), row({}, [])];
    expect(flat(build(rows, { state: [GONE] }))).toEqual([]);
    expect(flat(build(rows, { label: [GONE] }))).toEqual([]);
    expect(flat(build(rows, { assignee: [GONE] }))).toEqual([]);
    expect(flat(build(rows, { creator: [GONE] }))).toEqual([]);
    expect(flat(build(rows, { stateType: ['started'] }))).toEqual([]);
    expect(matchesFilter(rows[0] as TestRow, { state: [GONE] }, ctx())).toBe(false);
  });
});

describe('cycle, project and milestone', () => {
  const C_ACTIVE = '00000000-0000-4000-8000-0000000000d1';
  const C_NEXT = '00000000-0000-4000-8000-0000000000d2';
  const P1 = '00000000-0000-4000-8000-0000000000f1';
  const M1 = '00000000-0000-4000-8000-0000000000f2';

  it('the filter "cycle: none" keeps only issues without a cycle, ids keep their own', () => {
    const none = row({ cycle_id: null });
    const a = row({ cycle_id: C_ACTIVE });
    const b = row({ cycle_id: C_NEXT });
    const rows = [none, a, b];
    expect(flat(build(rows, { cycle: ['none'] }))).toEqual([none.id]);
    expect(flat(build(rows, { cycle: [C_ACTIVE] }))).toEqual([a.id]);
    expect(flat(build(rows, { cycle: ['none', C_NEXT] }))).toEqual([none.id, b.id]);
  });

  it('project and milestone filters work the same way', () => {
    const bare = row();
    const inProject = row({ project_id: P1 });
    const inMilestone = row({ project_id: P1, project_milestone_id: M1 });
    const rows = [bare, inProject, inMilestone];
    expect(flat(build(rows, { project: ['none'] }))).toEqual([bare.id]);
    expect(flat(build(rows, { project: [P1] }))).toEqual([inProject.id, inMilestone.id]);
    expect(flat(build(rows, { milestone: [M1] }))).toEqual([inMilestone.id]);
    expect(flat(build(rows, { milestone: ['none'] }))).toEqual([bare.id, inProject.id]);
  });
});

describe('days', () => {
  it('addDays moves across month and year ends, and leap days', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-11-26', -26)).toBe('2026-10-31');
  });
});
