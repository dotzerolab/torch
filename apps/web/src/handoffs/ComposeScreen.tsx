// `/inbox/new`: the composer, started on its own, from an issue (`?issue=ENG-12`, the issue's link, state and the start of
// its description go into the text) or as a reply (`?replyTo=<handoff id>`, the sender of that handoff is the recipient).
// What it starts from is read first, so the draft and the people never flash before the prefill.
import { useEffect, useState } from 'react';
import { useLocale, useT } from '../design/locale.tsx';
import { fetchHandoff } from '../inbox/api.ts';
import { handoffErrorMessage } from '../inbox/errors.ts';
import type { HandoffDto } from '../inbox/types.ts';
import { useTeamData } from '../issues/data.ts';
import { useIssue } from '../issues/useIssue.ts';
import { useIssueDetail } from '../issues/useIssueDetail.ts';
import { useLocation } from '../navigation.ts';
import { splitIdentifier } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { Composer, type ComposerIssue } from './Composer.tsx';

/** The issue of a team once the team's issues and its description are known. */
function IssueStart({
  workspaceId,
  memberId,
  team,
  number,
}: {
  workspaceId: string;
  memberId: string;
  team: SyncedTeam;
  number: number;
}) {
  const t = useT();
  const { row, ready } = useIssue(workspaceId, team, number);
  if (!row) {
    return ready ? (
      <>
        <p className="inbox__note" role="note">
          {t('handoff.compose.issueMissing')}
        </p>
        <Composer workspaceId={workspaceId} memberId={memberId} issue={null} replyTo={null} />
      </>
    ) : (
      <p className="inbox__note" aria-busy="true">
        {t('common.loading')}
      </p>
    );
  }
  return (
    <IssueDescriptionStart
      workspaceId={workspaceId}
      memberId={memberId}
      team={team}
      issue={{
        id: row.issue.id,
        identifier: row.identifier,
        title: row.issue.title,
        stateId: row.issue.state_id,
      }}
    />
  );
}

function IssueDescriptionStart({
  workspaceId,
  memberId,
  team,
  issue,
}: {
  workspaceId: string;
  memberId: string;
  team: SyncedTeam;
  issue: { id: string; identifier: string; title: string; stateId: string };
}) {
  const t = useT();
  const detail = useIssueDetail(workspaceId, team.id, issue.id);
  // The state name comes with the team's workflow; the description is a snapshot of its own.
  const data = useTeamData(workspaceId, team.id);
  if (!detail.ready) {
    return (
      <p className="inbox__note" aria-busy="true">
        {t('common.loading')}
      </p>
    );
  }
  const start: ComposerIssue = {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    stateName: data.statesById.get(issue.stateId)?.name ?? null,
    description: detail.description,
  };
  return <Composer workspaceId={workspaceId} memberId={memberId} issue={start} replyTo={null} />;
}

function ReplyStart({
  workspaceId,
  memberId,
  handoffId,
}: {
  workspaceId: string;
  memberId: string;
  handoffId: string;
}) {
  const t = useT();
  const locale = useLocale();
  const [state, setState] = useState<{ handoff: HandoffDto } | { error: unknown } | null>(null);
  useEffect(() => {
    let current = true;
    setState(null);
    fetchHandoff(workspaceId, handoffId).then(
      (handoff) => current && setState({ handoff }),
      (error: unknown) => current && setState({ error }),
    );
    return () => {
      current = false;
    };
  }, [workspaceId, handoffId]);
  if (state === null) {
    return (
      <p className="inbox__note" aria-busy="true">
        {t('common.loading')}
      </p>
    );
  }
  if ('error' in state) {
    return (
      <>
        <p className="inbox__note inbox__note--error" role="alert">
          {t('handoff.compose.replyMissing')} {handoffErrorMessage(locale, state.error)}
        </p>
        <Composer workspaceId={workspaceId} memberId={memberId} issue={null} replyTo={null} />
      </>
    );
  }
  return (
    <Composer workspaceId={workspaceId} memberId={memberId} issue={null} replyTo={state.handoff} />
  );
}

export function ComposeScreen() {
  const { workspace, teams, teamsReady } = useShell();
  const params = new URLSearchParams(useLocation().search);
  const issueParam = params.get('issue');
  const replyParam = params.get('replyTo');
  const t = useT();

  if (replyParam) {
    return (
      <ReplyStart
        key={replyParam}
        workspaceId={workspace.id}
        memberId={workspace.memberId}
        handoffId={replyParam}
      />
    );
  }
  if (issueParam) {
    const parts = splitIdentifier(issueParam);
    const team = parts ? teams.find((candidate) => candidate.key === parts.key) : undefined;
    if (parts && team) {
      return (
        <IssueStart
          key={issueParam}
          workspaceId={workspace.id}
          memberId={workspace.memberId}
          team={team}
          number={parts.number}
        />
      );
    }
    if (!teamsReady) {
      return (
        <p className="inbox__note" aria-busy="true">
          {t('common.loading')}
        </p>
      );
    }
    return (
      <>
        <p className="inbox__note" role="note">
          {t('handoff.compose.issueMissing')}
        </p>
        <Composer
          workspaceId={workspace.id}
          memberId={workspace.memberId}
          issue={null}
          replyTo={null}
        />
      </>
    );
  }
  return (
    <Composer
      workspaceId={workspace.id}
      memberId={workspace.memberId}
      issue={null}
      replyTo={null}
    />
  );
}
