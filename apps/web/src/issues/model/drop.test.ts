import { DEFAULT_DISPLAY } from '@torch/shared/views';
import { describe, expect, it } from 'vitest';
import { makeRow, STATES } from '../testing.ts';
import { canReorderWithin, dropTarget } from './drop.ts';
import type { IssueRow, Section } from './engine.ts';

const section = (group: Section['group'], id: string | null, rows: IssueRow[]): Section => ({
  key: `${group}:${id}`,
  group,
  id,
  rows,
});
const at = (n: number, sortOrder: number, extra = {}) =>
  makeRow(n, { sort_order: sortOrder, ...extra });

describe('dropTarget', () => {
  it('drop between two cards stores the midpoint', () => {
    const column = section('state', 's2', [at(2, 2), at(4, 4), at(6, 8)]);
    const dragged = at(9, 100, { state_id: 's2' });

    expect(dropTarget(column, 1, dragged, STATES)).toEqual({ sortOrder: 3 });
    expect(dropTarget(column, 2, dragged, STATES)).toEqual({ sortOrder: 6 });
  });

  it('drop at top is first - 1, and at the bottom last + 1', () => {
    const column = section('state', 's2', [at(2, 2), at(4, 4)]);
    const dragged = at(9, 100, { state_id: 's2' });

    expect(dropTarget(column, 0, dragged, STATES)).toEqual({ sortOrder: 1 });
    expect(dropTarget(column, 2, dragged, STATES)).toEqual({ sortOrder: 5 });
  });

  it("drop in an empty column sets 0, and the column's state when it is another one", () => {
    const empty = section('state', 's3', []);
    const dragged = at(4, 4, { state_id: 's2' });

    expect(dropTarget(empty, 0, dragged, STATES)).toEqual({ stateId: 's3', sortOrder: 0 });
  });

  it('drop on another column changes state and order in one patch', () => {
    const column = section('state', 's1', [at(1, 10), at(3, 20)]);
    const dragged = at(4, 4, { state_id: 's2' });

    expect(dropTarget(column, 1, dragged, STATES)).toEqual({ stateId: 's1', sortOrder: 15 });
  });

  it('the dragged card is not its own neighbour when it moves inside its column', () => {
    const column = section('state', 's2', [at(2, 2), at(4, 4), at(6, 6)]);
    const dragged = column.rows[0] as IssueRow;

    // Dropped at the end: the neighbours are the other two, the last of which is 6.
    expect(dropTarget(column, 3, dragged, STATES)).toEqual({ sortOrder: 7 });
    // Dropped where it already is (before the card that was under it): between nothing and 4, it stays first.
    expect(dropTarget(column, 0, dragged, STATES)).toEqual({ sortOrder: 3 });
  });

  it('an assignee column sets the assignee, "no assignee" clears it', () => {
    const dragged = at(4, 4, { assignee_id: 'me' });

    expect(dropTarget(section('assignee', 'm2', []), 0, dragged, STATES)).toEqual({
      assigneeId: 'm2',
      sortOrder: 0,
    });
    expect(dropTarget(section('assignee', null, []), 0, dragged, STATES)).toEqual({
      assigneeId: null,
      sortOrder: 0,
    });
  });

  it('a priority column sets the priority', () => {
    const dragged = at(4, 4, { priority: 0 });

    expect(dropTarget(section('priority', '2', []), 0, dragged, STATES)).toEqual({
      priority: 2,
      sortOrder: 0,
    });
  });

  it('a state type column moves the card to the first open state of that type', () => {
    const dragged = at(4, 4, { state_id: 's1' });

    expect(dropTarget(section('stateType', 'completed', []), 0, dragged, STATES)).toEqual({
      stateId: 's3',
      sortOrder: 0,
    });
  });

  it('leaves the group field alone when the card stays in its group', () => {
    const column = section('priority', '1', [at(1, 1, { priority: 1 })]);
    const dragged = at(5, 5, { priority: 1 });

    expect(dropTarget(column, 1, dragged, STATES)).toEqual({ sortOrder: 2 });
  });

  it('a list that is not grouped only reorders', () => {
    const all = section('none', null, [at(1, 1), at(2, 2)]);

    expect(dropTarget(all, 1, at(9, 9), STATES)).toEqual({ sortOrder: 1.5 });
  });

  it('a group that has no value to set (team) offers nothing across groups', () => {
    const other = section('team', 't2', [at(1, 1)]);

    expect(dropTarget(other, 0, at(9, 9, { team_id: 't1' }), STATES)).toBeNull();
  });

  it('non-manual order disables in-section drop and keeps the group change without an order', () => {
    const sorted = { ...DEFAULT_DISPLAY, order: 'priority' as const };
    const column = section('state', 's1', [at(1, 1), at(3, 3)]);

    expect(canReorderWithin(DEFAULT_DISPLAY)).toBe(true);
    expect(canReorderWithin(sorted)).toBe(false);
    expect(dropTarget(column, 1, at(4, 4, { state_id: 's2' }), STATES, sorted)).toEqual({
      stateId: 's1',
    });
    expect(dropTarget(column, 1, at(1, 1, { state_id: 's1' }), STATES, sorted)).toBeNull();
  });
});
