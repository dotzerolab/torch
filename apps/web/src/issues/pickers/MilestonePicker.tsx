import { useMemo } from 'react';
import { useT } from '../../design/locale.tsx';
import type { MilestoneDto } from '../../planning/types.ts';
import { PropertyPicker } from './PropertyPicker.tsx';

const NONE = 'none';

/** The milestones of the issue's project, in their order, and "No milestone". */
export function MilestonePicker({
  milestones,
  value,
  onChange,
  onClose,
}: {
  milestones: readonly MilestoneDto[];
  value: string | null;
  onChange: (milestoneId: string | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const options = useMemo(
    () => [
      { id: NONE, label: t('filter.milestone.none') },
      ...[...milestones]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((milestone) => ({ id: milestone.id, label: milestone.name })),
    ],
    [milestones, t],
  );
  return (
    <PropertyPicker
      label={t('picker.milestone')}
      options={options}
      selectedIds={[value === null ? NONE : value]}
      filterable={milestones.length > 8}
      onPick={(option) => onChange(option.id === NONE ? null : option.id)}
      onClose={onClose}
    />
  );
}
