import { useT } from '../design/locale.tsx';
import type { ProjectHealth } from '../planning/types.ts';

/** The health of the newest update, or a quiet dot when there is none. Its name is for a screen reader and a tooltip. */
export function HealthDot({
  health,
  showLabel = false,
}: {
  health: ProjectHealth | null;
  showLabel?: boolean;
}) {
  const t = useT();
  const label = health ? t(`projects.health.${health}`) : t('projects.health.none');
  return (
    <span
      className="health"
      data-health={health ?? 'none'}
      title={label}
      {...(showLabel ? {} : { role: 'img', 'aria-label': label })}
    >
      <span className="health__dot" aria-hidden="true" />
      {showLabel ? <span className="health__label">{label}</span> : null}
    </span>
  );
}
