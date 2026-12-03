import { describe, expect, it } from 'vitest';
import type { OutboxWrite } from '../../sync/outbox.ts';
import type { IssueRow } from './engine.ts';
import {
  applyLabelEdits,
  createRecentEdits,
  createSettlingCreates,
  labelEditsFromWrites,
  pendingCreates,
} from './pending.ts';

const WS = 'ws1';
const patch = (issueId: string, body: unknown, over: Partial<OutboxWrite> = {}): OutboxWrite => ({
  workspaceId: WS,
  teamId: 't1',
  method: 'PATCH',
  path: `/api/w/${WS}/issues/${issueId}`,
  body,
  idempotencyKey: `k-${issueId}-${Math.random()}`,
  ...over,
});
const row = (id: string, labelIds: string[]): IssueRow =>
  ({ id, issue: { id } as never, identifier: id, labelIds, pending: false }) as IssueRow;

describe('labelEditsFromWrites', () => {
  it('reads the label changes of queued issue updates, in order', () => {
    const edits = labelEditsFromWrites(
      [
        patch('a', { addLabelIds: ['l1'] }),
        patch('a', { removeLabelIds: ['l1'], addLabelIds: ['l2'] }),
        patch('b', { removeLabelIds: ['l9'] }),
      ],
      WS,
    );
    expect(edits).toEqual([
      { issueId: 'a', add: ['l1'], remove: [] },
      { issueId: 'a', add: ['l2'], remove: ['l1'] },
      { issueId: 'b', add: [], remove: ['l9'] },
    ]);
  });

  it('ignores what is not a label edit of an issue of this workspace', () => {
    expect(
      labelEditsFromWrites(
        [
          patch('a', { title: 'x' }),
          patch('a', { addLabelIds: [] }),
          patch('a', { addLabelIds: 'nope' }),
          patch('a', { addLabelIds: ['l1'] }, { method: 'DELETE' }),
          patch('a', { addLabelIds: ['l1'] }, { path: `/api/w/${WS}/teams/t1` }),
          patch('a', { addLabelIds: ['l1'] }, { workspaceId: 'other' }),
          patch('a', undefined),
        ],
        WS,
      ),
    ).toEqual([]);
  });
});

describe('applyLabelEdits', () => {
  it('shows a queued label edit before the server answers', () => {
    const rows = [row('a', ['l1']), row('b', [])];
    const shown = applyLabelEdits(rows, [{ issueId: 'a', add: ['l2'], remove: ['l1'] }]);
    expect(shown.map((r) => r.labelIds)).toEqual([['l2'], []]);
  });

  it('leaves the rows it does not touch as they were (the same objects)', () => {
    const rows = [row('a', ['l1']), row('b', [])];
    const shown = applyLabelEdits(rows, [{ issueId: 'a', add: ['l2'], remove: [] }]);
    expect(shown[1]).toBe(rows[1]);
    expect(shown[0]).not.toBe(rows[0]);
    expect(applyLabelEdits(rows, [])).toBe(rows);
  });

  it('is idempotent: an edit the rows already show changes nothing', () => {
    const rows = [row('a', ['l2'])];
    const shown = applyLabelEdits(rows, [{ issueId: 'a', add: ['l2'], remove: ['l1'] }]);
    expect(shown[0]).toBe(rows[0]);
  });

  it('applies several edits of one issue in the order they were made, without repeats', () => {
    const shown = applyLabelEdits(
      [row('a', [])],
      [
        { issueId: 'a', add: ['l1', 'l2'], remove: [] },
        { issueId: 'a', add: [], remove: ['l1'] },
        { issueId: 'a', add: ['l2'], remove: [] },
      ],
    );
    expect(shown[0]?.labelIds).toEqual(['l2']);
  });

  it('ignores an edit of an issue that is not in the list', () => {
    const rows = [row('a', [])];
    expect(applyLabelEdits(rows, [{ issueId: 'zzz', add: ['l1'], remove: [] }])).toEqual(rows);
  });
});

describe('recent edits', () => {
  it('keeps a confirmed edit visible for a few seconds, until the refreshed labels arrive', () => {
    let time = 1000;
    const recent = createRecentEdits(4000, () => time);
    recent.add({ issueId: 'a', add: ['l1'], remove: [] });
    expect(recent.active()).toEqual([{ issueId: 'a', add: ['l1'], remove: [] }]);
    time += 3999;
    expect(recent.active()).toHaveLength(1);
    time += 1;
    expect(recent.active()).toEqual([]);
  });

  it('keeps the edits in the order they were confirmed', () => {
    const recent = createRecentEdits(4000, () => 0);
    recent.add({ issueId: 'a', add: ['l1'], remove: [] });
    recent.add({ issueId: 'a', add: [], remove: ['l1'] });
    expect(recent.active().map((edit) => edit.remove)).toEqual([[], ['l1']]);
  });
});

describe('pendingCreates', () => {
  const TEAM = { id: 't1', key: 'ENG', workspaceId: WS };
  const context = { meId: 'me', defaultStateId: 's-backlog', now: '2026-12-02T10:00:00.000Z' };
  const create = (title: string, key: string, over: Record<string, unknown> = {}): OutboxWrite => ({
    workspaceId: WS,
    teamId: TEAM.id,
    method: 'POST',
    path: `/api/w/${WS}/issues`,
    body: { teamId: TEAM.id, title, ...over },
    idempotencyKey: key,
    meta: { kind: 'issue.create', teamId: TEAM.id, draft: { teamId: TEAM.id, title, ...over } },
  });

  it('builds one row per queued create, with no number and the pending mark', () => {
    const rows = pendingCreates([create('One', 'k1'), create('Two', 'k2')], TEAM, context);

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.id)).toEqual(['pending:k1', 'pending:k2']);
    for (const row of rows) {
      expect(row.pending).toBe(true);
      expect(row.identifier).toBe('');
      expect(row.issue.number).toBe(0);
      expect(row.issue.team_id).toBe('t1');
      expect(row.issue.creator_id).toBe('me');
    }
  });

  it('a queued create carries the creator of the signed-in person', () => {
    // The screens decide "may this person edit this issue" from `creator_id`: a guest edits the issues they made, also
    // the ones that wait in the queue.
    const rows = pendingCreates([create('One', 'k1')], TEAM, { ...context, meId: 'guest-member' });

    expect(rows.map((row) => row.issue.creator_id)).toEqual(['guest-member']);
  });

  it('takes state, priority, assignee, labels, estimate, due date and parent from the draft', () => {
    const [row] = pendingCreates(
      [
        create('Full', 'k1', {
          stateId: 's-started',
          priority: 2,
          assigneeId: 'm2',
          labelIds: ['l1', 'l2'],
          estimate: 5,
          dueDate: '2026-12-24',
          parentId: 'parent-1',
        }),
      ],
      TEAM,
      context,
    );

    expect(row?.issue).toMatchObject({
      title: 'Full',
      state_id: 's-started',
      priority: 2,
      assignee_id: 'm2',
      estimate: 5,
      due_date: '2026-12-24',
      parent_id: 'parent-1',
    });
    expect(row?.labelIds).toEqual(['l1', 'l2']);
  });

  it('puts an issue without a state in the default state, unassigned and with no priority', () => {
    const [row] = pendingCreates([create('Plain', 'k1')], TEAM, context);

    expect(row?.issue).toMatchObject({
      state_id: 's-backlog',
      priority: 0,
      assignee_id: null,
      estimate: null,
      due_date: null,
      parent_id: null,
    });
    expect(row?.labelIds).toEqual([]);
  });

  it('keeps the rows of this team only, and the creates only (not other writes or other teams)', () => {
    const rows = pendingCreates(
      [
        create('Mine', 'k1'),
        {
          ...create('Theirs', 'k2'),
          teamId: 't2',
          meta: { kind: 'issue.create', teamId: 't2', draft: { teamId: 't2', title: 'Theirs' } },
        },
        patch('x', { priority: 1 }),
        { ...create('Other workspace', 'k3'), workspaceId: 'other' },
      ],
      TEAM,
      context,
    );

    expect(rows.map((row) => row.issue.title)).toEqual(['Mine']);
  });

  it('puts every queued row above the real rows, the newest on top, like the server does', () => {
    const rows = pendingCreates([create('First', 'k1'), create('Second', 'k2')], TEAM, context);

    const [first, second] = rows;
    expect(first && second && second.issue.sort_order < first.issue.sort_order).toBe(true);
    expect(first && first.issue.sort_order < -1_000_000).toBe(true);
  });

  it('skips a create whose draft is not an issue draft (a record from an older version)', () => {
    const odd: OutboxWrite = { ...create('Odd', 'k1'), meta: undefined };

    expect(pendingCreates([odd], TEAM, context)).toEqual([]);
  });
});

describe('settling creates', () => {
  it('a create stays listed from the moment it is sent until the shape has it, then goes', () => {
    const settling = createSettlingCreates();
    const write = {
      workspaceId: WS,
      teamId: 't1',
      method: 'POST' as const,
      path: `/api/w/${WS}/issues`,
      body: { teamId: 't1', title: 'Sent' },
      idempotencyKey: 'k1',
      meta: { kind: 'issue.create' as const, teamId: 't1', draft: { teamId: 't1', title: 'Sent' } },
    };

    settling.add(write);
    expect(settling.active().map((entry) => entry.idempotencyKey)).toEqual(['k1']);
    settling.done('k1');

    expect(settling.active()).toEqual([]);
  });

  it('gives up on a create after its time to live, so a lost wake-up never keeps a ghost row', () => {
    let now = 0;
    const settling = createSettlingCreates(5000, () => now);
    settling.add({
      workspaceId: WS,
      method: 'POST',
      path: `/api/w/${WS}/issues`,
      idempotencyKey: 'k1',
    });

    now = 5001;

    expect(settling.active()).toEqual([]);
  });
});
