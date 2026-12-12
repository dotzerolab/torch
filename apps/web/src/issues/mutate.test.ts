import { describe, expect, it, vi } from 'vitest';
import type { ApiError } from '../api.ts';
import { mutationErrorMessage } from '../errors.ts';
import type { SyncedIssue } from '../sync/collections.ts';
import { WriteDropped } from '../sync/outbox.ts';

vi.mock('../sync/snapshot-hooks.ts', () => ({ snapshotWatch: { ownWrite: vi.fn() } }));

const { updateIssue } = await import('./mutate.ts');

const L1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const L2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STATE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const issue = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  workspace_id: 'ws1',
  team_id: 'team1',
  title: 'Old',
} as SyncedIssue;

/** A collection that records the draft the update callback produces and settles or fails as told. */
function collection(outcome: 'ok' | Error = 'ok') {
  const drafts: Array<Record<string, unknown>> = [];
  return {
    drafts,
    update: vi.fn((_key: string, change: (draft: Record<string, unknown>) => void) => {
      const draft: Record<string, unknown> = {};
      change(draft);
      drafts.push(draft);
      return {
        when: () => (outcome === 'ok' ? Promise.resolve() : Promise.reject(outcome)),
      };
    }),
  };
}

const deps = () => {
  const order: string[] = [];
  return {
    order,
    enqueue: vi.fn(async (write: { body?: unknown }) => {
      order.push('enqueue');
      void write;
      return { txid: 7 };
    }),
    refreshLabels: vi.fn(() => {
      order.push('refresh');
    }),
    confirmLabels: vi.fn(() => {
      order.push('confirm');
    }),
  };
};

describe('updateIssue', () => {
  it('sends scalar fields through the collection, as column changes', async () => {
    const issues = collection();
    const d = deps();
    await updateIssue(
      issues,
      issue,
      {
        stateId: STATE,
        priority: 2,
        assigneeId: null,
        estimate: 3,
        dueDate: '2026-12-01',
        sortOrder: 1.5,
      },
      d,
    );
    expect(issues.drafts).toEqual([
      {
        state_id: STATE,
        priority: 2,
        assignee_id: null,
        estimate: 3,
        due_date: '2026-12-01',
        sort_order: 1.5,
      },
    ]);
    expect(d.enqueue).not.toHaveBeenCalled();
    expect(d.refreshLabels).not.toHaveBeenCalled();
  });

  it('rolls back on 403 and keeps the code', async () => {
    const refused = new WriteDropped('lost-access', 403, 'forbidden', 'No.');
    const issues = collection(refused);
    const error = await updateIssue(issues, issue, { priority: 1 }, deps()).catch(
      (e: unknown) => e,
    );
    expect(error).toBe(refused);
    expect((error as ApiError).code).toBe('forbidden');
  });

  it('a label edit queues {addLabelIds} and refreshes issueLabels after the txid', async () => {
    const issues = collection();
    const d = deps();
    await updateIssue(issues, issue, { addLabelIds: [L1], removeLabelIds: [L2] }, d);
    expect(issues.update).not.toHaveBeenCalled();
    expect(d.enqueue).toHaveBeenCalledOnce();
    const write = d.enqueue.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(write).toMatchObject({
      workspaceId: 'ws1',
      teamId: 'team1',
      method: 'PATCH',
      path: `/api/w/ws1/issues/${issue.id}`,
      body: { addLabelIds: [L1], removeLabelIds: [L2] },
    });
    expect(typeof write.idempotencyKey).toBe('string');
    // The edit is kept visible before the labels are read again, so no chip blinks out in between.
    expect(d.order).toEqual(['enqueue', 'confirm', 'refresh']);
    expect(d.confirmLabels).toHaveBeenCalledWith({ issueId: issue.id, add: [L1], remove: [L2] });
    expect(d.refreshLabels).toHaveBeenCalledWith('ws1', 'team1');
  });

  it('a refused label edit rejects with the server code and refreshes nothing', async () => {
    const d = deps();
    d.enqueue.mockRejectedValueOnce(new WriteDropped('rejected', 400, 'invalid_input', 'Bad.'));
    const error = await updateIssue(collection(), issue, { addLabelIds: [L1] }, d).catch(
      (e: unknown) => e,
    );
    expect((error as ApiError).code).toBe('invalid_input');
    expect(d.refreshLabels).not.toHaveBeenCalled();
    expect(d.confirmLabels).not.toHaveBeenCalled();
  });

  it('scalar and label parts of one patch both go out', async () => {
    const issues = collection();
    const d = deps();
    await updateIssue(issues, issue, { priority: 4, addLabelIds: [L1] }, d);
    expect(issues.drafts).toEqual([{ priority: 4 }]);
    expect(d.enqueue).toHaveBeenCalledOnce();
    const sent = d.enqueue.mock.calls[0]?.[0] as unknown as { body: unknown };
    expect(sent.body).toEqual({ addLabelIds: [L1] });
  });

  it('refuses an invalid patch before anything is sent', async () => {
    const issues = collection();
    const d = deps();
    const error = await updateIssue(issues, issue, { priority: 9 }, d).catch((e: unknown) => e);
    expect((error as ApiError).code).toBe('invalid_input');
    expect(issues.update).not.toHaveBeenCalled();
    expect(d.enqueue).not.toHaveBeenCalled();
  });

  it('an empty patch is refused', async () => {
    const error = await updateIssue(collection(), issue, {}, deps()).catch((e: unknown) => e);
    expect((error as ApiError).code).toBe('invalid_input');
  });
});

describe('createIssue', () => {
  const TEAM = '11111111-1111-4111-8111-111111111111';
  const draft = { teamId: TEAM, title: 'Brand new', priority: 2 };

  const setup = () => {
    const order: string[] = [];
    const added: string[] = [];
    const done: string[] = [];
    return {
      order,
      added,
      done,
      deps: {
        enqueue: vi.fn(async (write: { idempotencyKey: string }) => {
          order.push(`enqueue:${added.length}`);
          void write;
          return { txid: 9 };
        }),
        awaitIssues: vi.fn(async () => {
          order.push('await');
        }),
        settling: {
          add: (write: { idempotencyKey: string }) => {
            order.push('settling-add');
            added.push(write.idempotencyKey);
          },
          done: (key: string) => {
            order.push('settling-done');
            done.push(key);
          },
        },
        newKey: () => 'key-1',
      },
    };
  };

  it('queues a POST of the draft with a fresh key and the draft as meta, and waits for the shape', async () => {
    const { createIssue } = await import('./mutate.ts');
    const { deps: d, order } = setup();

    const result = await createIssue('ws1', draft, d);

    expect(result).toEqual({ txid: 9 });
    expect(d.enqueue).toHaveBeenCalledWith({
      workspaceId: 'ws1',
      teamId: TEAM,
      method: 'POST',
      path: '/api/w/ws1/issues',
      body: draft,
      idempotencyKey: 'key-1',
      meta: { kind: 'issue.create', teamId: TEAM, draft },
    });
    expect(d.awaitIssues).toHaveBeenCalledWith('ws1', TEAM, 9);
    // The row is listed before the write is queued and taken off only once the shape has it: it never blinks out.
    expect(order).toEqual(['settling-add', 'enqueue:1', 'await', 'settling-done']);
  });

  it('refuses an empty title before anything is queued', async () => {
    const { createIssue } = await import('./mutate.ts');
    const { deps: d, added } = setup();

    await expect(createIssue('ws1', { teamId: TEAM, title: '   ' }, d)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    await expect(
      createIssue('ws1', { teamId: TEAM, title: 'x'.repeat(256) }, d),
    ).rejects.toMatchObject({ status: 400 });

    expect(d.enqueue).not.toHaveBeenCalled();
    expect(added).toEqual([]);
  });

  it('a refused create leaves the list at once and rejects with the refusal', async () => {
    const { createIssue } = await import('./mutate.ts');
    const { deps: d, done } = setup();
    d.enqueue.mockRejectedValueOnce(new WriteDropped('rejected', 422, 'invalid_reference', 'No.'));

    await expect(createIssue('ws1', draft, d)).rejects.toMatchObject({ status: 422 });

    expect(done).toEqual(['key-1']);
    expect(d.awaitIssues).not.toHaveBeenCalled();
  });

  it('does not send an external reference, whatever the draft holds', async () => {
    const { createIssue } = await import('./mutate.ts');
    const { deps: d } = setup();

    await createIssue(
      'ws1',
      { ...draft, externalRef: { source: 'import', id: '1' } } as typeof draft,
      d,
    );

    const sent = d.enqueue.mock.calls[0]?.[0] as unknown as { body: Record<string, unknown> };
    expect(sent.body.externalRef).toBeUndefined();
  });

  it('choosing a cycle changes the row at once, as a column change', async () => {
    const issues = collection();
    await updateIssue(issues, issue, { cycleId: STATE }, deps());
    expect(issues.drafts).toEqual([{ cycle_id: STATE }]);
    await updateIssue(issues, issue, { cycleId: null }, deps());
    expect(issues.drafts.at(-1)).toEqual({ cycle_id: null });
  });

  it('changing the project clears the milestone on the row, unless the change names one', async () => {
    const issues = collection();
    await updateIssue(issues, issue, { projectId: STATE }, deps());
    expect(issues.drafts.at(-1)).toEqual({ project_id: STATE, project_milestone_id: null });
    await updateIssue(issues, issue, { projectId: STATE, projectMilestoneId: L1 }, deps());
    expect(issues.drafts.at(-1)).toEqual({ project_id: STATE, project_milestone_id: L1 });
  });

  it('a 409 cycle_closed rolls the row back, keeps the code, and says it in words once', async () => {
    const refused = new WriteDropped('rejected', 409, 'cycle_closed', 'This cycle is completed.');
    const issues = collection(refused);
    const error = await updateIssue(issues, issue, { cycleId: STATE }, deps()).catch(
      (e: unknown) => e,
    );
    expect(error).toBe(refused);
    expect((error as ApiError).code).toBe('cycle_closed');
    expect(mutationErrorMessage('en', error, 'issue')).toMatch(/closed/i);
    expect(issues.update).toHaveBeenCalledTimes(1);
  });
});
