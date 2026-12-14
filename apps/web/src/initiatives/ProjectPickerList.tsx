import { useMemo } from 'react';
import { useT } from '../design/locale.tsx';
import { PropertyPicker } from '../issues/pickers/PropertyPicker.tsx';
import type { ProjectDto } from '../planning/types.ts';

/**
 * The projects that can still be added to an initiative: the ones the store lists (so only projects the person sees), not
 * archived and not in it already.
 */
export function ProjectPickerList({
  projects,
  linkedIds,
  onPick,
  onClose,
}: {
  projects: readonly ProjectDto[];
  linkedIds: ReadonlySet<string>;
  onPick: (project: ProjectDto) => void;
  onClose: () => void;
}) {
  const t = useT();
  const available = useMemo(
    () => projects.filter((project) => project.archivedAt === null && !linkedIds.has(project.id)),
    [projects, linkedIds],
  );
  if (available.length === 0)
    return <p className="projects__note">{t('initiatives.projects.none')}</p>;
  return (
    <PropertyPicker
      label={t('initiatives.projects.filter')}
      options={available.map((project) => ({ id: project.id, label: project.name }))}
      selectedIds={[]}
      onPick={(option) => {
        const project = available.find((candidate) => candidate.id === option.id);
        if (project) onPick(project);
      }}
      onClose={onClose}
    />
  );
}
