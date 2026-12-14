import { memo } from 'react';
import { useLocale, useT } from '../design/locale.tsx';
import { navigate } from '../navigation.ts';
import { formatDay } from '../planning/format.ts';
import type { RoadmapMarker, RoadmapProjectRow } from './layout.ts';

/** A bar is wide enough to carry the project's name when it has this many pixels. */
const NAME_FITS_PX = 90;

const open = (href: string) => (event: React.MouseEvent) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  navigate(href);
};

/** What a screen reader hears for a project: its name, status, dates and health. */
export function useProjectLabel(row: RoadmapProjectRow): string {
  const t = useT();
  const locale = useLocale();
  const { project } = row;
  const status = t(`projects.status.${project.status}`);
  const health = t(project.health ? `projects.health.${project.health}` : 'projects.health.none');
  if (row.unscheduled) return t('roadmap.bar.unscheduled', { name: project.name, status, health });
  const none = t('roadmap.date.none');
  return t('roadmap.bar.label', {
    name: project.name,
    status,
    from: project.startDate ? formatDay(locale, project.startDate) : none,
    to: project.targetDate ? formatDay(locale, project.targetDate) : none,
    health,
  });
}

/** The span of a project on the axis. A bar cut by the window says which end, with a notch and a hint. */
export const Bar = memo(function Bar({ row }: { row: RoadmapProjectRow }) {
  const t = useT();
  const label = useProjectLabel(row);
  const { bar, project } = row;
  if (!bar) return null;
  const clipped = bar.clippedStart
    ? bar.clippedEnd
      ? 'both'
      : 'start'
    : bar.clippedEnd
      ? 'end'
      : undefined;
  const href = `/projects/${project.id}`;
  const hint = [
    bar.clippedStart ? t('roadmap.clipped.start') : '',
    bar.clippedEnd ? t('roadmap.clipped.end') : '',
  ]
    .filter(Boolean)
    .join('. ');
  return (
    <a
      href={href}
      className="roadmap-bar"
      data-testid={`roadmap-bar-${project.id}`}
      data-status={project.status}
      data-health={project.health ?? 'none'}
      data-clipped={clipped}
      aria-label={label}
      title={hint === '' ? label : `${label}. ${hint}`}
      tabIndex={-1}
      style={{ left: bar.x, width: bar.w }}
      onClick={open(href)}
    >
      {bar.w >= NAME_FITS_PX ? (
        <span className="roadmap-bar__name">{project.name}</span>
      ) : (
        <span className="visually-hidden">{project.name}</span>
      )}
    </a>
  );
});

/** A project with no dates: a dot at the start of its row, with the words that say why there is no bar. */
export const UnscheduledDot = memo(function UnscheduledDot({ row }: { row: RoadmapProjectRow }) {
  const t = useT();
  const label = useProjectLabel(row);
  const href = `/projects/${row.project.id}`;
  return (
    <span className="roadmap-row__pin">
      <a
        href={href}
        className="roadmap-dot"
        data-testid={`roadmap-bar-${row.project.id}`}
        data-status={row.project.status}
        aria-label={label}
        tabIndex={-1}
        onClick={open(href)}
      >
        <span className="visually-hidden">{row.project.name}</span>
      </a>
      <span className="roadmap-row__note" aria-hidden="true">
        {t('roadmap.unscheduled')}
      </span>
    </span>
  );
});

/** A milestone on the project's row, where its date falls, whether or not the bar reaches it. */
export const MilestoneMark = memo(function MilestoneMark({ marker }: { marker: RoadmapMarker }) {
  const t = useT();
  const locale = useLocale();
  const date = formatDay(locale, marker.date);
  const label = t('roadmap.milestone', { name: marker.name, date });
  return (
    <span
      className="roadmap-milestone"
      role="img"
      aria-label={label}
      title={label}
      style={{ left: marker.x }}
    />
  );
});
