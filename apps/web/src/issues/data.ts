// What the issue screens read: the reference data of a team (states, labels, members) and the rows of its issues. The
// issues and the members are live shapes; everything else is a snapshot that is read again when it may have changed
// (`snapshot-hooks.ts`), so a screen adds one live connection (the issues of its team) and no more.
import { useLiveQuery } from '@tanstack/react-db';
import { useEffect, useMemo, useState } from 'react';
import type {
  SyncedIssue,
  SyncedIssueLabel,
  SyncedLabel,
  SyncedMember,
  SyncedTeam,
  SyncedWorkflowState,
} from '../sync/collections.ts';
import { isPerson } from '../sync/members.ts';
import { type OutboxWrite, outbox } from '../sync/outbox.ts';
import { useShape } from '../sync/shapes.ts';
import { useIssuesFeed, useSnapshot } from '../sync/snapshot-hooks.ts';
import type { IssueRow } from './model/engine.ts';
import {
  applyLabelEdits,
  defaultStateOf,
  labelEditsFromWrites,
  pendingCreates,
  recentLabelEdits,
  settlingCreates,
} from './model/pending.ts';
import { buildRows } from './model/row-model.ts';

export type TeamData = {
  /** Every state of the team in workflow order, archived ones included (an issue may still be in one). */
  states: SyncedWorkflowState[];
  /** The labels a picker offers: of the team and of the workspace, not archived; a group only when it has a label. */
  labels: SyncedLabel[];
  /** Active members. */
  members: SyncedMember[];
  statesById: ReadonlyMap<string, SyncedWorkflowState>;
  /** Every label, archived ones too: a chip of an archived label can still be drawn (and removed). */
  labelsById: ReadonlyMap<string, SyncedLabel>;
  /** Every member, deactivated ones too: an assignee who was deactivated keeps their name. */
  membersById: ReadonlyMap<string, SyncedMember>;
  /** The key of each team the states and labels come from, set when they come from several (My Issues). */
  teamKeys?: ReadonlyMap<string, string>;
  /** Everything is loaded. */
  ready: boolean;
  /** The states are loaded: enough to group a list (labels and names fill in when they arrive). */
  statesReady: boolean;
};

const EMPTY: never[] = [];

/** The reference data of one team or of several (My Issues): the rows of each table, put into what a picker or a chip reads. */
export function composeTeamData(input: {
  states: readonly SyncedWorkflowState[];
  labels: readonly SyncedLabel[];
  workspaceLabels: readonly SyncedLabel[];
  members: readonly SyncedMember[];
  ready: boolean;
  statesReady: boolean;
}): TeamData {
  const orderedStates = [...input.states].sort((a, b) => a.position - b.position);
  const allLabels = [...input.labels, ...input.workspaceLabels];
  const open = allLabels.filter((label) => label.archived_at === null);
  const groupsWithLabels = new Set(
    open.flatMap((label) => (label.parent_id ? [label.parent_id] : [])),
  );
  const usable = open.filter((label) => !label.is_group || groupsWithLabels.has(label.id));
  return {
    states: orderedStates,
    labels: usable,
    // The people to pick from: active, and never a service account. `membersById` below keeps every row, so a name still resolves.
    members: input.members.filter((member) => member.deactivated_at === null && isPerson(member)),
    statesById: new Map(orderedStates.map((state) => [state.id, state])),
    labelsById: new Map(allLabels.map((label) => [label.id, label])),
    membersById: new Map(input.members.map((member) => [member.id, member])),
    ready: input.ready,
    statesReady: input.statesReady,
  };
}

export function useTeamData(workspaceId: string, teamId: string): TeamData {
  const statesCollection = useSnapshot({ kind: 'workflowStates', workspaceId, teamId });
  const labelsCollection = useSnapshot({ kind: 'labels', workspaceId, teamId });
  const workspaceLabelsCollection = useSnapshot({ kind: 'workspaceLabels', workspaceId });
  const membersCollection = useShape({ kind: 'members', workspaceId });

  const states = useLiveQuery({ query: (q) => q.from({ row: statesCollection }) });
  const labels = useLiveQuery({ query: (q) => q.from({ row: labelsCollection }) });
  const workspaceLabels = useLiveQuery({
    query: (q) => q.from({ row: workspaceLabelsCollection }),
  });
  const members = useLiveQuery({ query: (q) => q.from({ row: membersCollection }) });

  const ready = states.isReady && labels.isReady && workspaceLabels.isReady && members.isReady;
  const { data: stateRows } = states;
  const { data: labelRows } = labels;
  const { data: workspaceLabelRows } = workspaceLabels;
  const { data: memberRows } = members;

  return useMemo(
    () =>
      composeTeamData({
        states: stateRows,
        labels: labelRows,
        workspaceLabels: workspaceLabelRows,
        members: memberRows,
        ready,
        statesReady: states.isReady,
      }),
    [stateRows, labelRows, workspaceLabelRows, memberRows, ready, states.isReady],
  );
}

/** The writes waiting on this device (every tab's), read again whenever the outbox says its queue changed. */
export function usePendingWrites(workspaceId: string): readonly OutboxWrite[] {
  const [writes, setWrites] = useState<readonly OutboxWrite[]>(EMPTY);
  useEffect(() => {
    let current = true;
    const load = () => {
      void outbox
        .pendingWrites(workspaceId)
        .then((list) => {
          if (current) setWrites(list);
        })
        .catch(() => {});
    };
    load();
    const unsubscribe = outbox.subscribe(load);
    return () => {
      current = false;
      unsubscribe();
    };
  }, [workspaceId]);
  return writes;
}

/** The creates the server accepted that the issues shape has not caught up with yet (see `settlingCreates`). */
function useSettlingWrites(): readonly OutboxWrite[] {
  const [writes, setWrites] = useState<readonly OutboxWrite[]>(() => settlingCreates.active());
  useEffect(() => {
    const load = () => setWrites(settlingCreates.active());
    load();
    return settlingCreates.subscribe(load);
  }, []);
  return writes;
}

/**
 * The rows of a team's issues, ready for the view engine: identifier, label ids, and the label edits that are queued or
 * just confirmed shown as if the server had them. Also keeps the team's snapshots fresh while its issues are on screen.
 */
export function useIssueRows(
  workspaceId: string,
  team: Pick<SyncedTeam, 'id' | 'key'>,
  /** Who looks and the states of the team: with them, the issues queued on this device are listed too. */
  context?: { meId: string; states: readonly SyncedWorkflowState[] },
): { rows: IssueRow[]; ready: boolean } {
  const issuesCollection = useShape({ kind: 'issues', workspaceId, teamId: team.id });
  const linksCollection = useSnapshot({ kind: 'issueLabels', workspaceId, teamId: team.id });
  useIssuesFeed(workspaceId, team.id);

  const issues = useLiveQuery({ query: (q) => q.from({ issue: issuesCollection }) });
  const links = useLiveQuery({ query: (q) => q.from({ link: linksCollection }) });
  const writes = usePendingWrites(workspaceId);
  const settling = useSettlingWrites();

  const { data: issueRows } = issues;
  const { data: linkRows } = links;
  const base = useMemo(
    () =>
      buildRows(
        issueRows as SyncedIssue[],
        linkRows as SyncedIssueLabel[],
        new Map([[team.id, team.key]]),
      ),
    [issueRows, linkRows, team.id, team.key],
  );
  const edited = useMemo(
    () =>
      applyLabelEdits(base, [
        ...recentLabelEdits.active(),
        ...labelEditsFromWrites(writes, workspaceId),
      ]),
    [base, writes, workspaceId],
  );
  const meId = context?.meId;
  const states = context?.states;
  const rows = useMemo(() => {
    if (meId === undefined || states === undefined) return edited;
    // What waits in the outbox (every tab's) and what was sent but is not in the shape yet, one row per key.
    const seen = new Set<string>();
    const queued = [...writes, ...settling].filter((write) => {
      if (seen.has(write.idempotencyKey)) return false;
      seen.add(write.idempotencyKey);
      return true;
    });
    const waiting = pendingCreates(
      queued,
      { id: team.id, key: team.key, workspaceId },
      { meId, defaultStateId: defaultStateOf(states) },
    );
    return waiting.length === 0 ? edited : [...edited, ...waiting];
  }, [edited, writes, settling, meId, states, team.id, team.key, workspaceId]);
  // The rows are there when the issues are; their labels may arrive a moment later and then appear on them.
  return { rows, ready: issues.isReady };
}
