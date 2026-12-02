import type { Locale } from '@torch/shared/i18n';
import { t } from '@torch/shared/i18n';
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import { useCallback, useMemo, useState } from 'react';
import { useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { navigate, useLocation } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { useShape } from '../sync/shapes.ts';
import { useIssueRows, useTeamData } from './data.ts';
import { IssueDetail } from './IssueDetail.tsx';
import { IssuePeek } from './IssuePeek.tsx';
import { IssuesView } from './IssuesView.tsx';
import { MyIssuesScreen } from './MyIssuesScreen.tsx';
import { localDay } from './model/day.ts';
import type { IssueRow, Section } from './model/engine.ts';
import { quickAddDefaults } from './model/quick-add.ts';
import { createIssue, setArchived, updateIssue } from './mutate.ts';
import { QuickAdd } from './QuickAdd.tsx';
import { sectionTitle } from './sections.ts';
import { useViewState } from './useViewState.ts';

/** The issues of one team: its rows, grouped and ordered, in the list. */
function TeamIssues({
  workspaceId,
  memberId,
  team,
  locale,
}: {
  workspaceId: string;
  memberId: string;
  team: SyncedTeam;
  locale: Locale;
}) {
  const issues = useShape({ kind: 'issues', workspaceId, teamId: team.id });
  const data = useTeamData(workspaceId, team.id);
  const { rows, ready } = useIssueRows(workspaceId, team, { meId: memberId, states: data.states });
  const translate = useT();
  const [error, setError] = useState<string | null>(null);
  const today = useMemo(() => localDay(), []);
  const view = useViewState(team.id);

  const update = useCallback(
    (row: IssueRow, patch: IssueUpdateInput) => {
      setError(null);
      // The change shows at once; a refusal rolls it back by itself and lands here with the server's code.
      updateIssue(issues, row.issue, patch).catch((failure: unknown) => {
        setError(mutationErrorMessage(locale, failure));
      });
    },
    [issues, locale],
  );
  const rename = useCallback((row: IssueRow, title: string) => update(row, { title }), [update]);
  // The bulk bar changes the selected issues one write each and counts the answers itself.
  const bulkUpdate = useCallback(
    (row: IssueRow, patch: IssueUpdateInput) => updateIssue(issues, row.issue, patch),
    [issues],
  );
  const bulkArchive = useCallback(
    (row: IssueRow, archived: boolean) => setArchived(row.issue, archived),
    [],
  );
  const { pathname, search } = useLocation();
  const peeked = new URLSearchParams(search).get('peek');
  const peek = useCallback(
    (row: IssueRow) => {
      if (!row.identifier) return;
      const params = new URLSearchParams(window.location.search);
      params.set('peek', row.identifier);
      navigate(`${pathname}?${params.toString()}`);
    },
    [pathname],
  );
  const closePeek = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    params.delete('peek');
    const rest = params.toString();
    navigate(rest ? `${pathname}?${rest}` : pathname, { replace: true });
  }, [pathname]);
  // The "+" of a section or a column adds an issue to that group; a refusal comes back as a toast (`useOutboxEvents`).
  const headerAction = useCallback(
    (section: Section) => {
      const defaults = quickAddDefaults(section, data.states);
      if (!defaults) return null;
      const group = sectionTitle(section, data, undefined, translate).text;
      return (
        <QuickAdd
          group={group}
          onAdd={(title) => {
            createIssue(workspaceId, { ...defaults, teamId: team.id, title }).catch(() => {});
          }}
        />
      );
    },
    [data, translate, workspaceId, team.id],
  );
  // Enter opens the page of the issue; a queued issue has no number to open yet.
  const open = useCallback((row: IssueRow) => {
    if (row.identifier) navigate(`/issues/${row.identifier}`);
  }, []);

  if (!ready || !data.statesReady) {
    return (
      <p className="issues__note" aria-busy="true">
        {t(locale, 'workspace.loading')}
      </p>
    );
  }
  return (
    <IssuesView
      rows={rows}
      data={data}
      meId={memberId}
      today={today}
      teamKey={team.key}
      teamName={team.name}
      view={view}
      error={error}
      onOpen={open}
      onPeek={peek}
      peekOpen={peeked !== null}
      onClosePeek={closePeek}
      renderHeaderAction={headerAction}
      aside={
        peeked ? (
          <IssuePeek
            workspaceId={workspaceId}
            team={team}
            identifier={peeked}
            onClose={closePeek}
          />
        ) : null
      }
      onRename={rename}
      onUpdate={update}
      onBulkUpdate={bulkUpdate}
      onBulkArchive={bulkArchive}
    />
  );
}

/** The screen of the issue routes: a team's issues, one issue, My Issues. */
export function IssuesScreen({ locale }: { locale: Locale }) {
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const { workspace, team, teams, teamsReady } = useShell();
  if (route.name === 'issue') {
    return (
      <IssueDetail
        workspaceId={workspace.id}
        teams={teams}
        teamsReady={teamsReady}
        identifier={route.identifier}
      />
    );
  }
  if (route.name === 'myIssues') {
    if (!teamsReady) {
      return (
        <p className="issues__note" aria-busy="true">
          {t(locale, 'workspace.loading')}
        </p>
      );
    }
    return (
      <MyIssuesScreen workspaceId={workspace.id} memberId={workspace.memberId} teams={teams} />
    );
  }
  if (!teamsReady) {
    return (
      <p className="issues__note" aria-busy="true">
        {t(locale, 'workspace.loading')}
      </p>
    );
  }
  if (teams.length === 0 || !team) {
    return <p className="issues__note">{t(locale, 'workspace.noTeams')}</p>;
  }
  return (
    <TeamIssues
      key={team.id}
      workspaceId={workspace.id}
      memberId={workspace.memberId}
      team={team}
      locale={locale}
    />
  );
}
