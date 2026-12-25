import type { Locale } from '@torch/shared/i18n';
import { t } from '@torch/shared/i18n';
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import type { SavedViewDto } from '@torch/shared/views';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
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
import { canDeleteSavedView, canEditSavedView, sameView } from './model/saved-view.ts';
import { decodeView } from './model/url.ts';
import { createIssue, setArchived, updateIssue } from './mutate.ts';
import { QuickAdd } from './QuickAdd.tsx';
import { SavedViewBar } from './SavedViewBar.tsx';
import { SaveViewDialog } from './SaveViewDialog.tsx';
import { sectionTitle } from './sections.ts';
import { useSavedViews } from './useSavedViews.ts';
import { useViewState } from './useViewState.ts';

/** The issues of one team: its rows, grouped and ordered, in the list. */
function TeamIssues({
  workspaceId,
  memberId,
  role,
  team,
  locale,
  savedView,
}: {
  workspaceId: string;
  memberId: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  team: SyncedTeam;
  locale: Locale;
  /** The saved view this screen shows: its filter and display options apply when it opens. */
  savedView?: SavedViewDto;
}) {
  const issues = useShape({ kind: 'issues', workspaceId, teamId: team.id });
  const data = useTeamData(workspaceId, team.id);
  const { rows, ready } = useIssueRows(workspaceId, team, { meId: memberId, states: data.states });
  const translate = useT();
  const [error, setError] = useState<string | null>(null);
  const today = useMemo(() => localDay(), []);
  // A saved view has its own options: it never reads or writes what this device used last for the team.
  const view = useViewState(team.id, undefined, { remember: savedView === undefined });
  const views = useSavedViews(workspaceId, team.id);
  const [saving, setSaving] = useState(false);
  const address = useLocation();

  // Opening a saved view puts its filter and display options in the address, once: from then on the address is the view
  // on screen, so the person's changes are in it (and the link carries them), and "Modified" compares it with the record.
  const [appliedId, setAppliedId] = useState<string | null>(null);
  const savedId = savedView?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: applies when the view opens, not when the address changes
  useEffect(() => {
    if (!savedView || appliedId === savedView.id) return;
    const decoded = decodeView(new URLSearchParams(address.search));
    const named = Object.keys(decoded.filter).length + Object.keys(decoded.display).length > 0;
    if (!named) view.apply(savedView.filters, savedView.display);
    setAppliedId(savedView.id);
  }, [savedId]);
  const modified = savedView
    ? !sameView({ filter: view.filter, display: view.display }, savedView)
    : false;

  const update = useCallback(
    (row: IssueRow, patch: IssueUpdateInput) => {
      setError(null);
      // The change shows at once; a refusal rolls it back by itself and lands here with the server's code.
      updateIssue(issues, row.issue, patch).catch((failure: unknown) => {
        setError(mutationErrorMessage(locale, failure, 'issue'));
      });
    },
    [issues, locale],
  );
  const rename = useCallback((row: IssueRow, title: string) => update(row, { title }), [update]);
  // A card dropped somewhere: the group field and the order in one change, so one write.
  const drop = useCallback(
    (row: IssueRow, patch: IssueUpdateInput) => update(row, patch),
    [update],
  );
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

  if (!ready || !data.statesReady || (savedView !== undefined && appliedId !== savedView.id)) {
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
      // A team that is being moved in takes no new issue, so its sections have no "+" either.
      renderHeaderAction={team.moving_from ? undefined : headerAction}
      header={
        savedView ? (
          <SavedViewBar
            view={savedView}
            modified={modified}
            canEdit={canEditSavedView(
              { workspaceId, memberId, role },
              { id: team.id, private: team.private },
              savedView,
            )}
            canDelete={canDeleteSavedView(
              { workspaceId, memberId, role },
              { id: team.id, private: team.private },
              savedView,
            )}
            onSave={async () => {
              await views.update(savedView.id, { filters: view.filter, display: view.display });
            }}
            onSaveAsNew={() => setSaving(true)}
            onDelete={async () => {
              await views.remove(savedView.id);
              navigate(`/teams/${encodeURIComponent(team.key)}`);
            }}
          />
        ) : null
      }
      toolbarExtra={
        <>
          {savedView ? null : (
            <Button size="sm" data-testid="save-view" onClick={() => setSaving(true)}>
              {translate('views.save')}
            </Button>
          )}
          {saving ? (
            <SaveViewDialog
              role={role}
              initialName=""
              onSave={async (name, shared) => {
                const created = await views.create({
                  name,
                  filters: view.filter,
                  display: view.display,
                  shared,
                });
                navigate(`/teams/${encodeURIComponent(team.key)}/views/${created.id}`);
              }}
              onClose={() => setSaving(false)}
            />
          ) : null}
        </>
      }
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
      onDropIssue={drop}
    />
  );
}

/** A saved view of a team: its issues with the view's filter and display options, or the word that it is gone. */
function TeamView({
  workspaceId,
  memberId,
  role,
  team,
  viewId,
  locale,
}: {
  workspaceId: string;
  memberId: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  team: SyncedTeam;
  viewId: string;
  locale: Locale;
}) {
  const translate = useT();
  const views = useSavedViews(workspaceId, team.id);
  const saved = views.views.find((candidate) => candidate.id === viewId);
  if (!views.ready) {
    return (
      <p className="issues__note" aria-busy="true">
        {translate('views.loading')}
      </p>
    );
  }
  // A view the server does not list for this person is gone for them: deleted, made personal by its owner, or of a team
  // they no longer see. Which one is not told (the server answers 404 for each).
  if (!saved) {
    return (
      <div className="issues__note" data-testid="view-unavailable">
        <h2>{translate('views.unavailable')}</h2>
        <p>{translate('views.unavailable.body')}</p>
        <a
          href={`/teams/${encodeURIComponent(team.key)}`}
          onClick={(event) => {
            event.preventDefault();
            navigate(`/teams/${encodeURIComponent(team.key)}`);
          }}
        >
          {translate('views.backToTeam', { team: team.name })}
        </a>
      </div>
    );
  }
  return (
    <TeamIssues
      workspaceId={workspaceId}
      memberId={memberId}
      role={role}
      team={team}
      locale={locale}
      savedView={saved}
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
  if (route.name === 'teamView') {
    return (
      <TeamView
        key={`${team.id}:${route.viewId}`}
        workspaceId={workspace.id}
        memberId={workspace.memberId}
        role={workspace.role}
        team={team}
        viewId={route.viewId}
        locale={locale}
      />
    );
  }
  return (
    <TeamIssues
      key={team.id}
      workspaceId={workspace.id}
      memberId={workspace.memberId}
      role={workspace.role}
      team={team}
      locale={locale}
    />
  );
}
