// One cycle: its header, the two charts and the issues that are in it. The address is `/teams/:key/cycles/:number`. The
// issue list is the team's own list over the issues of this cycle, with the team's saved views to apply to it.
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import type { ViewFilter } from '@torch/shared/views';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { Select } from '../design/components/Select.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { useIssueRows, useTeamData } from '../issues/data.ts';
import { IssuesView } from '../issues/IssuesView.tsx';
import { localDay } from '../issues/model/day.ts';
import type { IssueRow } from '../issues/model/engine.ts';
import { setArchived, updateIssue } from '../issues/mutate.ts';
import { useSavedViews } from '../issues/useSavedViews.ts';
import { useViewState } from '../issues/useViewState.ts';
import { navigate, useLocation } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import type { SyncedCycle, SyncedTeam } from '../sync/collections.ts';
import { useShape } from '../sync/shapes.ts';
import { CycleHeader } from './CycleHeader.tsx';
import { BurnChart } from './charts/BurnChart.tsx';
import { ScopeChart } from './charts/ScopeChart.tsx';
import { buildSeries, type ChartUnit, hasEstimates } from './charts/series.ts';
import { useCycleDetail, useCycles } from './useCycles.ts';
import './cycles.css';

/** The cycle is the screen's own filter: whatever an address or a saved view says about cycles does not apply here. */
function withoutCycle(filter: ViewFilter): ViewFilter {
  const { cycle: _cycle, ...rest } = filter;
  return rest;
}

function CycleIssues({
  workspaceId,
  memberId,
  team,
  cycle,
}: {
  workspaceId: string;
  memberId: string;
  team: SyncedTeam;
  cycle: SyncedCycle;
}) {
  const t = useT();
  const locale = useLocale();
  const issues = useShape({ kind: 'issues', workspaceId, teamId: team.id });
  const data = useTeamData(workspaceId, team.id);
  const { rows: all, ready } = useIssueRows(workspaceId, team, {
    meId: memberId,
    states: data.states,
  });
  // The fixed filter `cycle: [id]`: the rows of this cycle only, whatever the address says.
  const rows = useMemo(() => all.filter((row) => row.issue.cycle_id === cycle.id), [all, cycle.id]);
  const base = useViewState(`cycle:${cycle.id}`);
  const view = useMemo(
    () => ({
      ...base,
      filter: withoutCycle(base.filter),
      setFilter: (next: ViewFilter) => base.setFilter(withoutCycle(next)),
      apply: (filter: ViewFilter, display: typeof base.display) =>
        base.apply(withoutCycle(filter), display),
    }),
    [base],
  );
  const views = useSavedViews(workspaceId, team.id);
  const today = useMemo(() => localDay(), []);
  const [error, setError] = useState<string | null>(null);

  const update = useCallback(
    (row: IssueRow, patch: IssueUpdateInput) => {
      setError(null);
      updateIssue(issues, row.issue, patch).catch((failure: unknown) => {
        setError(mutationErrorMessage(locale, failure, 'issue'));
      });
    },
    [issues, locale],
  );
  const rename = useCallback((row: IssueRow, title: string) => update(row, { title }), [update]);
  const bulkUpdate = useCallback(
    (row: IssueRow, patch: IssueUpdateInput) => updateIssue(issues, row.issue, patch),
    [issues],
  );
  const bulkArchive = useCallback(
    (row: IssueRow, archived: boolean) => setArchived(row.issue, archived),
    [],
  );
  const open = useCallback((row: IssueRow) => {
    if (row.identifier) navigate(`/issues/${row.identifier}`);
  }, []);

  if (!ready || !data.statesReady) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('workspace.loading')}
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
      emptyText={t('cycle.empty')}
      onOpen={open}
      onRename={rename}
      onUpdate={update}
      onBulkUpdate={bulkUpdate}
      onBulkArchive={bulkArchive}
      onDropIssue={update}
      toolbarExtra={
        views.views.length > 0 ? (
          <Select
            label={t('cycle.views.apply')}
            value=""
            placeholder={t('cycle.views.apply')}
            onValueChange={(id) => {
              const saved = views.views.find((candidate) => candidate.id === id);
              if (saved) view.apply(saved.filters, saved.display);
            }}
            options={views.views.map((saved) => ({ value: saved.id, label: saved.name }))}
          />
        ) : null
      }
    />
  );
}

function CycleBody({
  workspaceId,
  memberId,
  role,
  team,
}: {
  workspaceId: string;
  memberId: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  team: SyncedTeam;
}) {
  const t = useT();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const number = route.name === 'cycle' ? route.number : -1;
  const { ready, groups, zone } = useCycles(workspaceId, team);
  const cycle = [groups.active, ...groups.upcoming, ...groups.completed].find(
    (candidate) => candidate?.number === number,
  );
  const detail = useCycleDetail(workspaceId, cycle?.id);
  const [choice, setChoice] = useState<ChartUnit | null>(null);
  const stats = detail.stats;
  // A cycle with no estimates has only the count; otherwise the person's choice, points to begin with.
  const unit: ChartUnit = stats && hasEstimates(stats) ? (choice ?? 'points') : 'count';
  const series = useMemo(
    () => (stats && cycle && zone ? buildSeries(stats, cycle, zone, unit) : null),
    [stats, cycle, zone, unit],
  );

  if (!ready) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('cycles.loading')}
      </p>
    );
  }
  if (!cycle) {
    const back = `/teams/${encodeURIComponent(team.key)}/cycles`;
    return (
      <div className="issues__note" data-testid="cycle-unavailable">
        <h2>{t('cycle.notFound.title')}</h2>
        <a
          href={back}
          onClick={(event) => {
            event.preventDefault();
            navigate(back);
          }}
        >
          {t('cycle.notFound.back', { team: team.name })}
        </a>
      </div>
    );
  }
  const numbers = series && series.scope.length > 0 ? series : null;
  return (
    <section
      className="cycle"
      aria-label={t('cycle.region', {
        name: cycle.name ?? t('cycle.name', { number: String(cycle.number) }),
        team: team.name,
      })}
      data-testid="cycle-screen"
    >
      <CycleHeader
        workspaceId={workspaceId}
        cycle={cycle}
        zone={zone}
        stats={stats}
        series={numbers}
        unit={unit}
        onUnit={setChoice}
        canComplete={role !== 'guest' && !cycle.completed_at && cycle.started_at !== null}
        onCompleted={detail.reload}
      />
      {numbers ? (
        <div className="cycle__charts">
          <ScopeChart series={numbers} unit={unit} />
          <BurnChart series={numbers} unit={unit} />
        </div>
      ) : stats ? (
        <EmptyState
          title={t('cycle.chart.empty.title')}
          description={t('cycle.chart.empty.body')}
        />
      ) : null}
      <CycleIssues workspaceId={workspaceId} memberId={memberId} team={team} cycle={cycle} />
    </section>
  );
}

export function CycleScreen() {
  const t = useT();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const { workspace, teams, teamsReady } = useShell();
  const key = route.name === 'cycle' ? route.key : null;
  const team = key === null ? undefined : teams.find((candidate) => candidate.key === key);
  // Same as the list: a team without cycles, or one the person cannot see, leaves before anything is drawn.
  const where =
    teamsReady && !team
      ? '/'
      : team && !team.cycles_enabled
        ? `/teams/${encodeURIComponent(team.key)}`
        : null;

  useEffect(() => {
    if (where) navigate(where, { replace: true });
  }, [where]);

  if (where) return <p className="issues__note" aria-busy="true" />;
  if (!teamsReady || !team) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('cycles.loading')}
      </p>
    );
  }
  return (
    <CycleBody
      key={`${team.id}:${route.name === 'cycle' ? route.number : ''}`}
      workspaceId={workspace.id}
      memberId={workspace.memberId}
      role={workspace.role}
      team={team}
    />
  );
}
