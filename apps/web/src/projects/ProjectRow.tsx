import { Avatar } from '../design/components/Avatar.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { AppLink } from '../planning/AppLink.tsx';
import { formatDay } from '../planning/format.ts';
import type { ProjectDto } from '../planning/types.ts';
import type { SyncedMember, SyncedTeam } from '../sync/collections.ts';
import { HealthDot } from './HealthDot.tsx';
import { StatusBadge } from './StatusBadge.tsx';

/** The teams of a project the person sees, as chips. A team the person cannot see is never named, whatever the list holds. */
export function visibleTeams(project: ProjectDto, teams: readonly SyncedTeam[]): SyncedTeam[] {
  const known = new Map(teams.map((team) => [team.id, team]));
  return project.teamIds.flatMap((id) => {
    const team = known.get(id);
    return team ? [team] : [];
  });
}

export function ProjectRow({
  project,
  teams,
  lead,
}: {
  project: ProjectDto;
  teams: readonly SyncedTeam[];
  lead: SyncedMember | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const { issues, done } = project.progress;
  const share = issues === 0 ? 0 : Math.round((done / issues) * 100);
  return (
    <li
      className="project-row"
      data-testid={`project-row-${project.id}`}
      data-archived={project.archivedAt ? 'true' : undefined}
    >
      <AppLink
        href={`/projects/${project.id}`}
        className="project-row__link"
        testId={`project-name-${project.id}`}
      >
        {project.icon ? (
          <span className="project-row__icon" aria-hidden="true">
            {project.icon}
          </span>
        ) : null}
        {project.name}
      </AppLink>
      {project.archivedAt ? (
        <span className="project-row__flag">{t('projects.row.archived')}</span>
      ) : null}
      <StatusBadge status={project.status} />
      <HealthDot health={project.health} />
      <span
        className="project-row__lead"
        title={lead ? t('projects.row.lead', { name: lead.name }) : undefined}
      >
        {lead ? (
          <Avatar name={lead.name} size="sm" />
        ) : (
          <span className="project-row__nolead">{t('projects.row.noLead')}</span>
        )}
      </span>
      <span className="project-row__teams">
        {visibleTeams(project, teams).map((team) => (
          <span key={team.id} className="project-chip" title={team.name}>
            {team.key}
          </span>
        ))}
      </span>
      <span className="project-row__target">
        {project.targetDate
          ? t('projects.row.target', { date: formatDay(locale, project.targetDate) })
          : ''}
      </span>
      <span
        className="project-row__progress"
        title={
          issues === 0
            ? t('projects.row.noIssues')
            : t('projects.row.progress', { done: String(done), issues: String(issues) })
        }
      >
        <span
          className="progress"
          role="img"
          aria-label={
            issues === 0
              ? t('projects.row.noIssues')
              : t('projects.row.progress', { done: String(done), issues: String(issues) })
          }
        >
          <span className="progress__bar" style={{ width: `${share}%` }} />
        </span>
        <span className="project-row__percent">{issues === 0 ? '' : `${share}%`}</span>
      </span>
    </li>
  );
}
