// One issue of a team by its identifier, as a side preview or as a page: finds the row in the team's loaded issues,
// reads the description and the followers, and sends every change the person makes. An issue that is not there (it never
// was, or the person cannot see it) is one "not found" state; one that was there and leaves closes the panel.
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AttachmentList } from '../attachments/index.ts';
import { CommentThread } from '../comments/index.ts';
import { useToast } from '../design/components/Toast.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { splitIdentifier } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { useShape } from '../sync/shapes.ts';
import { createDialog } from './create-store.ts';
import { useTeamData } from './data.ts';
import { IssueActivity } from './IssueActivity.tsx';
import { IssuePanelView } from './IssuePanelView.tsx';
import { Links } from './Links.tsx';
import { localDay } from './model/day.ts';
import { relationsOf, subIssueProgress } from './model/detail.ts';
import type { IssueRow } from './model/engine.ts';
import {
  addLink,
  addRelation,
  removeLink,
  removeRelation,
  saveDescription,
  setArchived,
  setSubscribed,
  updateIssue,
} from './mutate.ts';
import { Relations } from './Relations.tsx';
import { SubIssues } from './SubIssues.tsx';
import { Subscribers } from './Subscribers.tsx';
import { useCanEditIssue } from './useCanEditIssue.ts';
import { useIssue } from './useIssue.ts';
import { useIssueDetail } from './useIssueDetail.ts';

/** The one text for an issue that does not exist and one the person cannot see: it must not tell them apart. */
export function IssueNotFound() {
  const t = useT();
  return (
    <p className="issues__note" data-testid="issue-not-found">
      {t('issue.notFound')}
    </p>
  );
}

function Loaded({
  workspaceId,
  team,
  row,
  rows,
  variant,
  onClose,
}: {
  workspaceId: string;
  team: SyncedTeam;
  row: IssueRow;
  rows: IssueRow[];
  variant: 'peek' | 'page';
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const toast = useToast();
  const { workspace } = useShell();
  const meId = workspace.memberId;
  const data = useTeamData(workspaceId, team.id);
  const issues = useShape({ kind: 'issues', workspaceId, teamId: team.id });
  const detail = useIssueDetail(workspaceId, team.id, row.id);
  const today = useMemo(() => localDay(), []);
  const [error, setError] = useState<string | null>(null);
  const fail = useCallback(
    (failure: unknown) => setError(mutationErrorMessage(locale, failure, 'issue')),
    [locale],
  );

  // What was just saved shows at once and stays until the snapshot of the issue agrees.
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    if (saved !== null && detail.description === saved) setSaved(null);
  }, [saved, detail.description]);
  // The same for the follow toggle.
  const [follow, setFollow] = useState<boolean | null>(null);
  const following = detail.subscriberIds.includes(meId);
  useEffect(() => {
    if (follow !== null && following === follow) setFollow(null);
  }, [follow, following]);
  const subscribed = follow ?? following;

  const copy = (what: 'identifier' | 'link') => {
    const text =
      what === 'identifier' ? row.identifier : `${window.location.origin}/issues/${row.identifier}`;
    navigator.clipboard?.writeText(text).then(
      () => toast.show({ message: t('issue.copied') }),
      () => {},
    );
  };

  const archived = row.issue.archived_at !== null;
  // A guest edits only the issues they created; on the others they read, comment, attach, follow and add sub-issues.
  const editable = useCanEditIssue()(row.issue);
  const waiting = archived || row.pending;
  const readOnly = waiting || !editable;
  const relations = useMemo(
    () => relationsOf(detail.relations, row.id),
    [detail.relations, row.id],
  );
  const progress = useMemo(
    () => subIssueProgress(rows, row.id, data.statesById),
    [rows, row.id, data.statesById],
  );
  const parent = row.issue.parent_id
    ? rows.find((other) => other.id === row.issue.parent_id)
    : undefined;
  const run = (job: Promise<unknown>) => {
    setError(null);
    job.catch(fail);
  };
  const sections = (
    <>
      <AttachmentList
        workspaceId={workspaceId}
        teamId={row.issue.team_id}
        issueId={row.id}
        readOnly={archived}
      />
      <SubIssues
        parent={parent}
        subIssues={progress.children}
        done={progress.done}
        data={data}
        onAdd={
          waiting
            ? undefined
            : () =>
                createDialog.open({ teamId: row.issue.team_id, parentId: row.id }, row.identifier)
        }
      />
      <Relations
        relations={relations}
        rows={rows}
        self={row}
        readOnly={readOnly}
        onAdd={(type, otherId) => run(addRelation(row.issue, otherId, type))}
        onRemove={(relationId) => run(removeRelation(row.issue, relationId))}
      />
      <Links
        links={detail.links}
        readOnly={readOnly}
        onAdd={(url, title) => addLink(row.issue, url, title)}
        onRemove={(linkId) => run(removeLink(row.issue, linkId))}
      />
      <Subscribers
        subscriberIds={detail.subscriberIds}
        members={data.members}
        membersById={data.membersById}
        meId={meId}
        readOnly={waiting}
        othersLocked={!editable}
        onAdd={(memberId) => run(setSubscribed(row.issue, memberId, true))}
        onRemoveSelf={() => run(setSubscribed(row.issue, meId, false))}
      />
      <IssueActivity activity={detail.activity} data={data} />
      <CommentThread
        workspaceId={workspaceId}
        teamId={row.issue.team_id}
        issueId={row.id}
        issueIdentifier={row.identifier}
        readOnly={archived}
        compact={variant === 'peek'}
      />
    </>
  );

  return (
    <IssuePanelView
      editable={editable}
      sections={sections}
      row={row}
      data={data}
      teamName={team.name}
      teamKey={team.key}
      meId={meId}
      today={today}
      variant={variant}
      description={saved ?? detail.description}
      subscribed={subscribed}
      error={error}
      onUpdate={(patch: IssueUpdateInput) => {
        setError(null);
        updateIssue(issues, row.issue, patch).catch(fail);
      }}
      onSaveDescription={async (text) => {
        setError(null);
        await saveDescription(row.issue, text);
        setSaved(text);
      }}
      onToggleSubscribe={() => {
        const next = !subscribed;
        const before = follow;
        setError(null);
        setFollow(next);
        setSubscribed(row.issue, meId, next).catch((failure: unknown) => {
          setFollow(before);
          fail(failure);
        });
      }}
      onSetArchived={(archived) => {
        setError(null);
        setArchived(row.issue, archived).catch(fail);
      }}
      onCopy={copy}
      onClose={onClose}
    />
  );
}

export function IssuePanel({
  workspaceId,
  team,
  identifier,
  variant,
  onClose,
}: {
  workspaceId: string;
  team: SyncedTeam;
  identifier: string;
  variant: 'peek' | 'page';
  /** Closes the panel: the peek leaves the address, the page goes back to the team. */
  onClose: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const split = splitIdentifier(identifier);
  const number = split && split.key === team.key ? split.number : -1;
  const { row, rows, ready, gone } = useIssue(workspaceId, team, number);

  useEffect(() => {
    if (!gone) return;
    toast.show({ message: t('issue.unavailable') });
    onClose();
  }, [gone, toast, t, onClose]);

  if (row) {
    return (
      <Loaded
        workspaceId={workspaceId}
        team={team}
        row={row}
        rows={rows}
        variant={variant}
        onClose={onClose}
      />
    );
  }
  if (gone) return null;
  if (!ready && number > 0) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('workspace.loading')}
      </p>
    );
  }
  return <IssueNotFound />;
}
