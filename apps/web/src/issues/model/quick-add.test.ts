import { describe, expect, it } from 'vitest';
import { STATES } from '../testing.ts';
import type { Section } from './engine.ts';
import { quickAddDefaults } from './quick-add.ts';

const section = (group: Section['group'], id: string | null): Section => ({
  key: `${group}:${id}`,
  group,
  id,
  rows: [],
});

describe('quickAddDefaults', () => {
  it('a state section creates in that state', () => {
    expect(quickAddDefaults(section('state', 's2'), STATES)).toEqual({ stateId: 's2' });
  });

  it('a state type section creates in the first open state of that type', () => {
    expect(quickAddDefaults(section('stateType', 'completed'), STATES)).toEqual({ stateId: 's3' });
  });

  it('an archived state, or a type the team has no state for, offers no quick add', () => {
    const archived = STATES.map((state) =>
      state.id === 's2' ? { ...state, archived_at: '2026-01-01T00:00:00Z' } : state,
    );

    expect(quickAddDefaults(section('state', 's2'), archived)).toBeNull();
    expect(quickAddDefaults(section('stateType', 'canceled'), STATES)).toBeNull();
    expect(quickAddDefaults(section('state', null), STATES)).toBeNull();
  });

  it('an assignee section assigns, "no assignee" leaves the issue unassigned', () => {
    expect(quickAddDefaults(section('assignee', 'm2'), STATES)).toEqual({ assigneeId: 'm2' });
    expect(quickAddDefaults(section('assignee', null), STATES)).toEqual({});
  });

  it('a priority section sets the priority', () => {
    expect(quickAddDefaults(section('priority', '3'), STATES)).toEqual({ priority: 3 });
    expect(quickAddDefaults(section('priority', '0'), STATES)).toEqual({ priority: 0 });
  });

  it('a team section or an ungrouped list offers none: there the issue has no natural home', () => {
    expect(quickAddDefaults(section('team', 't'), STATES)).toBeNull();
    expect(quickAddDefaults(section('none', null), STATES)).toBeNull();
  });
});
