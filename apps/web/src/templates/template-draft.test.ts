import { describe, expect, it } from 'vitest';
import type { SyncedLabel, SyncedMember, SyncedWorkflowState } from '../sync/collections.ts';
import { dueInDaysOf, fieldsOfDraft, templateToDraft } from './template-draft.ts';

const state = (id: string, over: Partial<SyncedWorkflowState> = {}): SyncedWorkflowState => ({
  id,
  workspace_id: 'w1',
  team_id: 't1',
  name: `State ${id}`,
  type: 'unstarted',
  position: 1,
  color: '#aaaaaa',
  archived_at: null,
  ...over,
});
const label = (id: string, over: Partial<SyncedLabel> = {}): SyncedLabel => ({
  id,
  workspace_id: 'w1',
  team_id: null,
  parent_id: null,
  name: `Label ${id}`,
  color: '#bbbbbb',
  is_group: false,
  archived_at: null,
  created_at: '2026-11-01T10:00:00Z',
  ...over,
});
const member = (id: string, over: Partial<SyncedMember> = {}): SyncedMember => ({
  id,
  workspace_id: 'w1',
  name: `Person ${id}`,
  handle: id,
  role: 'member',
  kind: 'person',
  locale: 'en',
  deactivated_at: null,
  created_at: '2026-11-01T10:00:00Z',
  ...over,
});

const context = {
  states: [state('s1'), state('s2'), state('old', { archived_at: '2026-11-02T10:00:00Z' })],
  labels: [label('l1'), label('l2'), label('gone', { archived_at: '2026-11-02T10:00:00Z' })],
  members: [member('m1'), member('m2'), member('left', { deactivated_at: '2026-11-02T10:00:00Z' })],
  today: '2026-12-02',
};

describe('templateToDraft', () => {
  it('fills every field the template holds', () => {
    const { draft, dropped } = templateToDraft(
      {
        title: 'Crash on save',
        description: '- [ ] steps',
        stateId: 's2',
        priority: 2,
        estimate: 3,
        assigneeId: 'm1',
        labelIds: ['l1', 'l2'],
        dueInDays: 7,
      },
      context,
    );

    expect(draft).toEqual({
      title: 'Crash on save',
      description: '- [ ] steps',
      stateId: 's2',
      priority: 2,
      estimate: 3,
      assigneeId: 'm1',
      labelIds: ['l1', 'l2'],
      dueDate: '2026-12-09',
    });
    expect(dropped).toEqual([]);
  });

  it('gives only what the template holds', () => {
    expect(templateToDraft({ priority: 1 }, context)).toEqual({
      draft: { priority: 1 },
      dropped: [],
    });
    expect(templateToDraft({}, context)).toEqual({ draft: {}, dropped: [] });
  });

  it('drops an archived state, an unknown label and a deactivated assignee, and says so', () => {
    const { draft, dropped } = templateToDraft(
      {
        priority: 3,
        stateId: 'old',
        labelIds: ['l1', 'unknown', 'gone'],
        assigneeId: 'left',
      },
      context,
    );

    expect(draft).toEqual({ priority: 3, labelIds: ['l1'] });
    expect(dropped.sort()).toEqual(['assignee', 'labels', 'state']);
  });

  it('drops an unknown state and an unknown assignee, and keeps a template that only lost its labels', () => {
    expect(templateToDraft({ stateId: 'nope' }, context)).toEqual({
      draft: {},
      dropped: ['state'],
    });
    expect(templateToDraft({ assigneeId: 'nobody' }, context).dropped).toEqual(['assignee']);
    expect(templateToDraft({ labelIds: ['gone'] }, context)).toEqual({
      draft: {},
      dropped: ['labels'],
    });
  });

  it('turns the due date into today plus the days', () => {
    expect(templateToDraft({ dueInDays: 0 }, context).draft.dueDate).toBe('2026-12-02');
    expect(templateToDraft({ dueInDays: 3 }, context).draft.dueDate).toBe('2026-12-05');
    expect(templateToDraft({ dueInDays: 30 }, context).draft.dueDate).toBe('2027-01-01');
    expect(
      templateToDraft({ dueInDays: 1 }, { ...context, today: '2026-12-31' }).draft.dueDate,
    ).toBe('2027-01-01');
  });

  it('keeps an estimate and an assignee that are cleared on purpose', () => {
    expect(templateToDraft({ estimate: null, assigneeId: null }, context).draft).toEqual({
      estimate: null,
      assigneeId: null,
    });
  });

  it('keeps a title and a description the person already typed', () => {
    const { draft } = templateToDraft(
      { title: 'From the template', description: 'Template text', priority: 1 },
      { ...context, typed: { title: 'My own title', description: 'My own text' } },
    );

    expect(draft).toEqual({ priority: 1 });
  });

  it('fills the title and the description when what was typed is blank', () => {
    const { draft } = templateToDraft(
      { title: 'From the template', description: 'Template text' },
      { ...context, typed: { title: '   ', description: '' } },
    );

    expect(draft).toEqual({ title: 'From the template', description: 'Template text' });
  });
});

describe('dueInDaysOf', () => {
  it('counts the days from today to the due date, and nothing for a past or a far date', () => {
    expect(dueInDaysOf('2026-12-02', '2026-12-02')).toBe(0);
    expect(dueInDaysOf('2026-12-02', '2026-12-09')).toBe(7);
    expect(dueInDaysOf('2026-12-02', '2027-12-02')).toBe(365);
    expect(dueInDaysOf('2026-12-02', '2027-12-03')).toBeUndefined();
    expect(dueInDaysOf('2026-12-02', '2026-12-01')).toBeUndefined();
    expect(dueInDaysOf('2026-12-02', null)).toBeUndefined();
    expect(dueInDaysOf('2026-12-02', undefined)).toBeUndefined();
  });
});

describe('fieldsOfDraft', () => {
  it('saves only what the person set, with the due date as days from today', () => {
    expect(
      fieldsOfDraft(
        {
          title: '  Crash  ',
          description: '- [ ] a',
          stateId: 's2',
          priority: 2,
          estimate: 3,
          assigneeId: 'm1',
          labelIds: ['l1'],
          dueDate: '2026-12-09',
        },
        '2026-12-02',
      ),
    ).toEqual({
      title: 'Crash',
      description: '- [ ] a',
      stateId: 's2',
      priority: 2,
      estimate: 3,
      assigneeId: 'm1',
      labelIds: ['l1'],
      dueInDays: 7,
    });
  });

  it('leaves out a blank title and description, an empty label list and a date that is not ahead', () => {
    expect(
      fieldsOfDraft(
        { title: ' ', description: '  ', labelIds: [], dueDate: '2026-11-01' },
        '2026-12-02',
      ),
    ).toEqual({});
    expect(fieldsOfDraft({ title: '' }, '2026-12-02')).toEqual({});
  });

  it('round-trips with templateToDraft', () => {
    const fields = { title: 'A', priority: 1, labelIds: ['l1'], dueInDays: 5 };
    const { draft } = templateToDraft(fields, context);

    expect(fieldsOfDraft({ title: '', ...draft }, context.today)).toEqual(fields);
  });
});
