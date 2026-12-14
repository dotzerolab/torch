import { useMemo } from 'react';
import { useT } from '../../design/locale.tsx';
import type { ProjectDto } from '../../planning/types.ts';
import { PropertyPicker } from './PropertyPicker.tsx';

const NONE = 'none';

/**
 * The projects an issue can be put in: those the person sees that list the team of the issue (of every selected issue, in a
 * bulk change) and are not archived, and "No project". The project the issue is in already stays listed, so the current
 * value is never blank, and can be left.
 */
export function ProjectPicker({
  projects,
  teamIds,
  value,
  onChange,
  onClose,
}: {
  projects: readonly ProjectDto[];
  /** The team of the issue, or the teams of the selected issues. */
  teamIds: readonly string[];
  value: string | null;
  onChange: (projectId: string | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const options = useMemo(() => {
    const offered = projects.filter(
      (project) =>
        (project.archivedAt === null && teamIds.every((id) => project.teamIds.includes(id))) ||
        project.id === value,
    );
    return [
      { id: NONE, label: t('filter.project.none') },
      ...offered.map((project) => ({
        id: project.id,
        label: project.name,
        ...(project.archivedAt ? { hint: t('projects.row.archived') } : {}),
      })),
    ];
  }, [projects, teamIds, value, t]);
  return (
    <PropertyPicker
      label={t('picker.project')}
      options={options}
      selectedIds={[value === null ? NONE : value]}
      onPick={(option) => onChange(option.id === NONE ? null : option.id)}
      onClose={onClose}
    />
  );
}
