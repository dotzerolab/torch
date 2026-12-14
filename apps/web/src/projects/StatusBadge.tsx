import { useT } from '../design/locale.tsx';
import type { ProjectStatus } from '../planning/types.ts';

/** A project's status as a dot and its name; the colour never carries the meaning alone. */
export function StatusBadge({ status }: { status: ProjectStatus }) {
  const t = useT();
  return (
    <span className="project-status" data-status={status}>
      <span className="project-status__dot" aria-hidden="true" />
      {t(`projects.status.${status}`)}
    </span>
  );
}
