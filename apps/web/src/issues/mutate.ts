// Changing an issue from a screen. Scalar fields go through the issues collection (the change shows at once and a refusal
// rolls it back); labels have no column on the issue, so a label edit goes through the outbox and the label snapshot is
// read again once the server has it. Either way a refusal rejects with the server's code (`mutationErrorMessage`).
import {
  type IssueCreateInput,
  type IssueUpdateInput,
  issueCreateInput,
  issueLinkInput,
  issueUpdateInput,
  type RELATION_INPUT_TYPES,
} from '@torch/shared/mutations/issue';
import { ApiError } from '../api.ts';
import { awaitSynced, type SyncedIssue } from '../sync/collections.ts';
import { enqueueWrite, type OutboxWrite } from '../sync/outbox.ts';
import { syncRegistry } from '../sync/shapes.ts';
import { snapshotWatch } from '../sync/snapshot-hooks.ts';
import { recentLabelEdits, settlingCreates } from './model/pending.ts';

/** What `updateIssue` needs of the issues collection: an optimistic update that settles or fails. */
export type IssuesCollection = {
  update(
    key: string,
    change: (draft: SyncedIssue) => void,
  ): { when(state: 'settled'): Promise<unknown> };
};

export type UpdateDeps = {
  enqueue: (write: OutboxWrite) => Promise<{ txid: number }>;
  /** The labels of the issue changed on the server: read them again. */
  refreshLabels: (workspaceId: string, teamId: string) => void;
  /** The server accepted a label edit that the label snapshot does not show yet: keep it visible until it does. */
  confirmLabels: (edit: { issueId: string; add: string[]; remove: string[] }) => void;
};

const defaultDeps: UpdateDeps = {
  enqueue: enqueueWrite,
  refreshLabels: (workspaceId, teamId) =>
    snapshotWatch.ownWrite({ workspaceId, teamId, kinds: ['issueLabels'] }),
  confirmLabels: (edit) => recentLabelEdits.add(edit),
};

/** The columns of the row a scalar field of the update changes. */
function applyScalars(draft: SyncedIssue, patch: IssueUpdateInput) {
  if (patch.title !== undefined) draft.title = patch.title;
  if (patch.priority !== undefined) draft.priority = patch.priority;
  if (patch.stateId !== undefined) draft.state_id = patch.stateId;
  if (patch.assigneeId !== undefined) draft.assignee_id = patch.assigneeId;
  if (patch.estimate !== undefined) draft.estimate = patch.estimate;
  if (patch.dueDate !== undefined) draft.due_date = patch.dueDate;
  if (patch.parentId !== undefined) draft.parent_id = patch.parentId;
  if (patch.sortOrder !== undefined) draft.sort_order = patch.sortOrder;
  if (patch.cycleId !== undefined) draft.cycle_id = patch.cycleId;
  if (patch.projectId !== undefined) {
    draft.project_id = patch.projectId;
    // The server clears the milestone when the project changes, unless the change names one of the new project.
    if (patch.projectMilestoneId === undefined) draft.project_milestone_id = null;
  }
  if (patch.projectMilestoneId !== undefined) draft.project_milestone_id = patch.projectMilestoneId;
}

export async function updateIssue(
  issues: IssuesCollection,
  issue: Pick<SyncedIssue, 'id' | 'workspace_id' | 'team_id'>,
  patch: IssueUpdateInput,
  deps: UpdateDeps = defaultDeps,
): Promise<void> {
  const parsed = issueUpdateInput.safeParse(patch);
  if (!parsed.success) {
    throw new ApiError(
      400,
      'invalid_input',
      parsed.error.issues[0]?.message ?? 'The change is not valid.',
    );
  }
  const { addLabelIds, removeLabelIds, ...scalars } = parsed.data;
  const jobs: Promise<unknown>[] = [];

  if (Object.values(scalars).some((value) => value !== undefined)) {
    const transaction = issues.update(issue.id, (draft) => applyScalars(draft, scalars));
    jobs.push(transaction.when('settled'));
  }
  if (addLabelIds?.length || removeLabelIds?.length) {
    jobs.push(
      deps
        .enqueue({
          workspaceId: issue.workspace_id,
          teamId: issue.team_id,
          method: 'PATCH',
          path: `/api/w/${issue.workspace_id}/issues/${issue.id}`,
          body: { addLabelIds, removeLabelIds },
          idempotencyKey: crypto.randomUUID(),
        })
        .then(() => {
          deps.confirmLabels({
            issueId: issue.id,
            add: addLabelIds ?? [],
            remove: removeLabelIds ?? [],
          });
          deps.refreshLabels(issue.workspace_id, issue.team_id);
        }),
    );
  }
  await Promise.all(jobs);
}

// ---- writes of the issue panel: they go through the outbox (they survive a reload and replay with their key) ----

type SnapshotKind = 'issueDetail' | 'issueSubscribers' | 'issueRelations' | 'issueLinks';

export type DetailDeps = {
  enqueue: (write: OutboxWrite) => Promise<{ txid: number }>;
  /** Read the held snapshots of these kinds again: the write changed what they hold. */
  refresh: (workspaceId: string, teamId: string, kinds: SnapshotKind[]) => void;
};

const detailDeps: DetailDeps = {
  enqueue: enqueueWrite,
  refresh: (workspaceId, teamId, kinds) => snapshotWatch.ownWrite({ workspaceId, teamId, kinds }),
};

type IssueRef = Pick<SyncedIssue, 'id' | 'workspace_id' | 'team_id'>;

const issuePath = (issue: IssueRef) => `/api/w/${issue.workspace_id}/issues/${issue.id}`;

/** The description is not in the list shape: it is a PATCH, and the opened issue's snapshot is read again. */
export async function saveDescription(
  issue: IssueRef,
  description: string,
  deps: DetailDeps = detailDeps,
): Promise<void> {
  await deps.enqueue({
    workspaceId: issue.workspace_id,
    teamId: issue.team_id,
    method: 'PATCH',
    path: issuePath(issue),
    body: { description },
    idempotencyKey: crypto.randomUUID(),
  });
  deps.refresh(issue.workspace_id, issue.team_id, ['issueDetail']);
}

export async function setSubscribed(
  issue: IssueRef,
  memberId: string,
  subscribed: boolean,
  deps: DetailDeps = detailDeps,
): Promise<void> {
  await deps.enqueue({
    workspaceId: issue.workspace_id,
    teamId: issue.team_id,
    method: subscribed ? 'PUT' : 'DELETE',
    path: `${issuePath(issue)}/subscribers/${memberId}`,
    idempotencyKey: crypto.randomUUID(),
  });
  deps.refresh(issue.workspace_id, issue.team_id, ['issueSubscribers']);
}

/** The issues shape carries `archived_at` back by itself; nothing else needs reading again. */
export async function setArchived(
  issue: IssueRef,
  archived: boolean,
  deps: Pick<DetailDeps, 'enqueue'> = detailDeps,
): Promise<void> {
  await deps.enqueue({
    workspaceId: issue.workspace_id,
    teamId: issue.team_id,
    method: 'POST',
    path: `${issuePath(issue)}/${archived ? 'archive' : 'unarchive'}`,
    idempotencyKey: crypto.randomUUID(),
  });
}

/** `type` is what the person chose: `blocked_by` is `blocks` read from the other end, and the server turns it round. */
export async function addRelation(
  issue: IssueRef,
  relatedIssueId: string,
  type: (typeof RELATION_INPUT_TYPES)[number],
  deps: DetailDeps = detailDeps,
): Promise<void> {
  await deps.enqueue({
    workspaceId: issue.workspace_id,
    teamId: issue.team_id,
    method: 'POST',
    path: `${issuePath(issue)}/relations`,
    body: { relatedIssueId, type },
    idempotencyKey: crypto.randomUUID(),
  });
  deps.refresh(issue.workspace_id, issue.team_id, ['issueRelations']);
}

export async function removeRelation(
  issue: IssueRef,
  relationId: string,
  deps: DetailDeps = detailDeps,
): Promise<void> {
  await deps.enqueue({
    workspaceId: issue.workspace_id,
    teamId: issue.team_id,
    method: 'DELETE',
    path: `${issuePath(issue)}/relations/${relationId}`,
    idempotencyKey: crypto.randomUUID(),
  });
  deps.refresh(issue.workspace_id, issue.team_id, ['issueRelations']);
}

/** The address is checked here with the server's own rule, so a mistake is answered at once and nothing is queued. */
export async function addLink(
  issue: IssueRef,
  url: string,
  title: string | undefined,
  deps: DetailDeps = detailDeps,
): Promise<void> {
  const parsed = issueLinkInput.safeParse({ url: url.trim(), title: title?.trim() || undefined });
  if (!parsed.success) throw new ApiError(400, 'invalid_input', 'The link is not valid.');
  await deps.enqueue({
    workspaceId: issue.workspace_id,
    teamId: issue.team_id,
    method: 'POST',
    path: `${issuePath(issue)}/links`,
    body: parsed.data,
    idempotencyKey: crypto.randomUUID(),
  });
  deps.refresh(issue.workspace_id, issue.team_id, ['issueLinks']);
}

export async function removeLink(
  issue: IssueRef,
  linkId: string,
  deps: DetailDeps = detailDeps,
): Promise<void> {
  await deps.enqueue({
    workspaceId: issue.workspace_id,
    teamId: issue.team_id,
    method: 'DELETE',
    path: `${issuePath(issue)}/links/${linkId}`,
    idempotencyKey: crypto.randomUUID(),
  });
  deps.refresh(issue.workspace_id, issue.team_id, ['issueLinks']);
}

// ---- creating an issue ----

export type CreateDeps = {
  enqueue: (write: OutboxWrite) => Promise<{ txid: number }>;
  /** Waits until the issues shape of the team has the transaction (it may also give up: the write is done either way). */
  awaitIssues: (workspaceId: string, teamId: string, txid: number) => Promise<void>;
  settling: { add: (write: OutboxWrite) => void; done: (idempotencyKey: string) => void };
  newKey: () => string;
};

const createDeps: CreateDeps = {
  enqueue: enqueueWrite,
  awaitIssues: (workspaceId, teamId, txid) =>
    awaitSynced(syncRegistry.get({ kind: 'issues', workspaceId, teamId }), txid),
  settling: settlingCreates,
  newKey: () => crypto.randomUUID(),
};

/**
 * Makes an issue. The write is queued on the device (it survives a reload and a lost connection) and sent with its key, so
 * a replay cannot make the issue twice; until the server numbers it the screens show it as a waiting row (`pendingCreates`).
 * Resolves when the server has accepted it and the issues shape holds the row; rejects with the server's refusal.
 */
export async function createIssue(
  workspaceId: string,
  draft: IssueCreateInput,
  deps: CreateDeps = createDeps,
): Promise<{ txid: number }> {
  // `externalRef` is for imports: a screen never sets it.
  const { externalRef: _imported, ...input } = draft;
  const parsed = issueCreateInput.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(
      400,
      'invalid_input',
      parsed.error.issues[0]?.message ?? 'The issue is not valid.',
    );
  }
  const write: OutboxWrite = {
    workspaceId,
    teamId: parsed.data.teamId,
    method: 'POST',
    path: `/api/w/${workspaceId}/issues`,
    body: parsed.data,
    idempotencyKey: deps.newKey(),
    meta: { kind: 'issue.create', teamId: parsed.data.teamId, draft: parsed.data },
  };
  // Listed before it is queued and until the shape has it: the issue never blinks out between "sent" and "in the list".
  deps.settling.add(write);
  try {
    const { txid } = await deps.enqueue(write);
    await deps.awaitIssues(workspaceId, parsed.data.teamId, txid);
    return { txid };
  } finally {
    deps.settling.done(write.idempotencyKey);
  }
}
