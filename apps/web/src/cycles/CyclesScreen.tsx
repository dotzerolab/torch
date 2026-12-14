// The cycles of a team: the active one first, then the upcoming ones, then the completed ones (the older ones folded
// away). The address is `/teams/:key/cycles`; a team that does not use cycles has no such screen and is sent to its issues.
import { useEffect, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { navigate, useLocation } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { CycleCard } from './CycleCard.tsx';
import { COMPLETED_VISIBLE, useCycles } from './useCycles.ts';
import './cycles.css';

function CyclesList({ workspaceId, team }: { workspaceId: string; team: SyncedTeam }) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { ready, groups, zone, stats } = useCycles(workspaceId, team);
  const [all, setAll] = useState(false);

  if (!ready) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('cycles.loading')}
      </p>
    );
  }
  const { active, upcoming, completed } = groups;
  const shownCompleted = all ? completed : completed.slice(0, COMPLETED_VISIBLE);
  const hidden = completed.length - shownCompleted.length;
  const none = !active && upcoming.length === 0 && completed.length === 0;

  return (
    <section
      className="cycles"
      aria-label={t('cycles.region', { team: team.name })}
      data-testid="cycles-screen"
    >
      <h1 className="cycles__title">{t('cycles.title', { team: team.name })}</h1>
      {none ? (
        <EmptyState title={t('cycles.empty.title')} description={t('cycles.empty.body')} />
      ) : null}
      {active ? (
        <section className="cycles__section" aria-labelledby="cycles-active">
          <h2 className="cycles__heading" id="cycles-active">
            {t('cycles.section.active')}
          </h2>
          <ul className="cycles__list">
            <CycleCard
              cycle={active}
              teamKey={team.key}
              zone={zone}
              locale={locale}
              stats={stats}
            />
          </ul>
        </section>
      ) : null}
      {upcoming.length > 0 ? (
        <section className="cycles__section" aria-labelledby="cycles-upcoming">
          <h2 className="cycles__heading" id="cycles-upcoming">
            {t('cycles.section.upcoming')}
          </h2>
          <ul className="cycles__list">
            {upcoming.map((cycle) => (
              <CycleCard
                key={cycle.id}
                cycle={cycle}
                teamKey={team.key}
                zone={zone}
                locale={locale}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {completed.length > 0 ? (
        <section className="cycles__section" aria-labelledby="cycles-completed">
          <h2 className="cycles__heading" id="cycles-completed">
            {t('cycles.section.completed')}
          </h2>
          <ul className="cycles__list">
            {shownCompleted.map((cycle) => (
              <CycleCard
                key={cycle.id}
                cycle={cycle}
                teamKey={team.key}
                zone={zone}
                locale={locale}
              />
            ))}
          </ul>
          {completed.length > COMPLETED_VISIBLE ? (
            <Button size="sm" onClick={() => setAll((current) => !current)}>
              {all ? t('cycles.completed.less') : tn('cycles.completed.more', hidden)}
            </Button>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}

export function CyclesScreen() {
  const t = useT();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const { workspace, teams, teamsReady } = useShell();
  const key = route.name === 'cycles' ? route.key : null;
  const team = key === null ? undefined : teams.find((candidate) => candidate.key === key);
  // A team the person cannot see is no team; a team that does not use cycles has no cycles to show. Both leave at once,
  // before anything is drawn, so the screen never flashes.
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
  return <CyclesList key={team.id} workspaceId={workspace.id} team={team} />;
}
