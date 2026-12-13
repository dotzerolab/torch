// The triage queue of a team: the issues that guests and integrations created wait here until somebody who works the
// queue accepts, declines or marks them as a duplicate. The address is `/teams/:key/triage`.
import { useEffect } from 'react';
import { useLocale, useT } from '../design/locale.tsx';
import { navigate, useLocation } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import { TriageQueue } from './TriageQueue.tsx';

export function TriageScreen() {
  const t = useT();
  const locale = useLocale();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const { workspace, teams, teamsReady } = useShell();
  const key = route.name === 'triage' ? route.key : null;
  const team = key === null ? undefined : teams.find((candidate) => candidate.key === key);
  const guest = workspace.role === 'guest';
  // A guest never works a queue; a team that does not have one has no queue to open; a team the person cannot see is no team.
  const where =
    guest || (teamsReady && !team)
      ? '/'
      : team && !team.triage_enabled
        ? `/teams/${encodeURIComponent(team.key)}`
        : null;

  useEffect(() => {
    if (where) navigate(where, { replace: true });
  }, [where]);

  // Redirecting: nothing to draw until the address changes.
  if (where) return <p className="issues__note" aria-busy="true" />;
  if (!teamsReady || !team) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('common.loading')}
      </p>
    );
  }
  return <TriageQueue key={team.id} workspaceId={workspace.id} team={team} locale={locale} />;
}
