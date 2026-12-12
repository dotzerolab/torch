// What the screens show before the server has answered (builder decision 5): the queued writes on this device, from every
// tab, are the source of truth for "not yet confirmed", so what shows survives a reload and does not depend on one tab's
// memory. Label edits are the case: they go through the outbox, not through the issues collection, so no optimistic row
// carries them.
import type { IssueCreateInput } from '@torch/shared/mutations/issue';
import type { OutboxWrite } from '../../sync/outbox.ts';
import type { IssueRow } from './engine.ts';

export type LabelEdit = { issueId: string; add: string[]; remove: string[] };

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** The label changes in the queued updates of issues of the workspace, in the order they were queued. */
export function labelEditsFromWrites(
  writes: readonly OutboxWrite[],
  workspaceId: string,
): LabelEdit[] {
  const prefix = `/api/w/${workspaceId}/issues/`;
  const edits: LabelEdit[] = [];
  for (const write of writes) {
    if (write.method !== 'PATCH' || write.workspaceId !== workspaceId) continue;
    if (!write.path.startsWith(prefix)) continue;
    const issueId = write.path.slice(prefix.length);
    if (!issueId || issueId.includes('/')) continue;
    const body = (write.body ?? {}) as { addLabelIds?: unknown; removeLabelIds?: unknown };
    const add = strings(body.addLabelIds);
    const remove = strings(body.removeLabelIds);
    if (add.length === 0 && remove.length === 0) continue;
    edits.push({ issueId, add, remove });
  }
  return edits;
}

/** The rows with the queued label edits applied. A row nothing changes keeps its object, so a list re-renders only what moved. */
export function applyLabelEdits(rows: IssueRow[], edits: readonly LabelEdit[]): IssueRow[] {
  if (edits.length === 0) return rows;
  const byIssue = new Map<string, LabelEdit[]>();
  for (const edit of edits) {
    const list = byIssue.get(edit.issueId);
    if (list) list.push(edit);
    else byIssue.set(edit.issueId, [edit]);
  }
  return rows.map((row) => {
    const mine = byIssue.get(row.id);
    if (!mine) return row;
    let labels = row.labelIds;
    for (const edit of mine) {
      const next = labels.filter((id) => !edit.remove.includes(id));
      for (const id of edit.add) if (!next.includes(id)) next.push(id);
      labels = next;
    }
    const same =
      labels.length === row.labelIds.length && labels.every((id, i) => id === row.labelIds[i]);
    return same ? row : { ...row, labelIds: labels };
  });
}

/**
 * Label edits the server has accepted and the label snapshot has not caught up with yet: they stay visible for a few
 * seconds, so a chip does not vanish between "the write is over" and "the labels were read again".
 */
export function createRecentEdits(ttlMs = 4000, now: () => number = () => Date.now()) {
  let entries: Array<{ edit: LabelEdit; until: number }> = [];
  return {
    add(edit: LabelEdit) {
      entries.push({ edit, until: now() + ttlMs });
    },
    active(): LabelEdit[] {
      const time = now();
      entries = entries.filter((entry) => entry.until > time);
      return entries.map((entry) => entry.edit);
    },
  };
}

export const recentLabelEdits = createRecentEdits();

// ---- issues made on this device that the server has not answered for ----

/** The id of the row of a queued create: never a real issue id, so nothing can open or update it. */
export const PENDING_PREFIX = 'pending:';
export const isPendingId = (id: string): boolean => id.startsWith(PENDING_PREFIX);

/** Queued rows sit below every real row of their state; the newest is the lowest, as the server puts a new issue on top. */
const PENDING_SORT_BASE = -1e15;

export type CreateContext = {
  meId: string;
  /** The state a create without a state lands in (the team's first backlog state, else its first unstarted one). */
  defaultStateId: string | null;
  /** The time shown for the row; an ISO string. */
  now?: string;
};

/** The first state a new issue lands in when the draft names none: the server's rule. */
export function defaultStateOf(
  states: readonly { id: string; type: string; position: number; archived_at: string | null }[],
): string | null {
  const open = states.filter((state) => state.archived_at === null);
  const first = (type: string) =>
    open.filter((state) => state.type === type).sort((a, b) => a.position - b.position)[0];
  return (first('backlog') ?? first('unstarted'))?.id ?? null;
}

const isCreate = (write: OutboxWrite, workspaceId: string, teamId: string): boolean =>
  write.method === 'POST' &&
  write.workspaceId === workspaceId &&
  write.meta?.kind === 'issue.create' &&
  write.meta.teamId === teamId;

/** The row an issue draft shows as: no number, the fields of the draft, the pending mark that makes it read-only. */
export function rowOfDraft(
  draft: Omit<IssueCreateInput, 'teamId'> & { teamId: string },
  id: string,
  team: { id: string; workspaceId: string },
  context: CreateContext,
  sortOrder: number,
): IssueRow | null {
  const stateId = draft.stateId ?? context.defaultStateId;
  if (!stateId) return null;
  const now = context.now ?? new Date().toISOString();
  return {
    id,
    identifier: '',
    pending: true,
    labelIds: [...(draft.labelIds ?? [])],
    issue: {
      id,
      workspace_id: team.workspaceId,
      team_id: team.id,
      number: 0,
      title: draft.title,
      state_id: stateId,
      priority: draft.priority ?? 0,
      assignee_id: draft.assigneeId ?? null,
      creator_id: context.meId,
      created_at: now,
      updated_at: now,
      archived_at: null,
      estimate: draft.estimate ?? null,
      due_date: draft.dueDate ?? null,
      parent_id: draft.parentId ?? null,
      sort_order: sortOrder,
      started_at: null,
      completed_at: null,
      canceled_at: null,
      cycle_id: draft.cycleId ?? null,
      project_id: draft.projectId ?? null,
      project_milestone_id: draft.projectMilestoneId ?? null,
    },
  };
}

/**
 * One row per create that waits on this device (every tab's), as the screens show it: no number (the server numbers an
 * issue when it answers), the fields of the draft, the pending mark that makes it read-only.
 */
export function pendingCreates(
  writes: readonly OutboxWrite[],
  team: { id: string; key: string; workspaceId: string },
  context: CreateContext,
): IssueRow[] {
  const rows: IssueRow[] = [];
  for (const write of writes) {
    if (!isCreate(write, team.workspaceId, team.id) || write.meta?.kind !== 'issue.create') {
      continue;
    }
    const row = rowOfDraft(
      write.meta.draft,
      `${PENDING_PREFIX}${write.idempotencyKey}`,
      team,
      context,
      PENDING_SORT_BASE - rows.length,
    );
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Creates the server has accepted and the issues shape has not caught up with yet. Between "the write left the queue" and
 * "the row is in the list" the person must still see the issue, or it would blink out for a moment. The page that sent
 * the create takes it off the list when the shape has the row (`done`); `ttlMs` is only a net for a wake-up that is lost.
 */
export function createSettlingCreates(ttlMs = 15_000, now: () => number = () => Date.now()) {
  let entries: Array<{ write: OutboxWrite; until: number }> = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    add(write: OutboxWrite) {
      entries.push({ write, until: now() + ttlMs });
      notify();
    },
    done(idempotencyKey: string) {
      const before = entries.length;
      entries = entries.filter((entry) => entry.write.idempotencyKey !== idempotencyKey);
      if (entries.length !== before) notify();
    },
    active(): OutboxWrite[] {
      const time = now();
      entries = entries.filter((entry) => entry.until > time);
      return entries.map((entry) => entry.write);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const settlingCreates = createSettlingCreates();
