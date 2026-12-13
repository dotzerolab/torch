import { useMemo } from 'react';
import { useT } from '../../design/locale.tsx';
import { type CycleLike, cycleName, cyclePhase, pickableCycles } from '../model/cycles.ts';
import { PropertyPicker } from './PropertyPicker.tsx';

const NONE = 'none';

/**
 * The cycles an issue can be put in: the active one, the upcoming ones, and "No cycle". A completed cycle is not offered,
 * but the one the issue is already in stays in the list so the current value is not blank.
 */
export function CyclePicker({
  cycles,
  value,
  onChange,
  onClose,
}: {
  cycles: readonly CycleLike[];
  value: string | null;
  onChange: (cycleId: string | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const options = useMemo(() => {
    const offered = pickableCycles(cycles);
    const current = cycles.find((cycle) => cycle.id === value);
    if (current && !offered.includes(current)) offered.push(current);
    return [
      { id: NONE, label: t('picker.cycle.none') },
      ...offered.map((cycle) => ({
        id: cycle.id,
        label: cycleName(cycle, t),
        hint: t(`cycle.phase.${cyclePhase(cycle)}`),
      })),
    ];
  }, [cycles, value, t]);
  return (
    <PropertyPicker
      label={t('picker.cycle')}
      options={options}
      selectedIds={[value === null ? NONE : value]}
      filterable={false}
      onPick={(option) => onChange(option.id === NONE ? null : option.id)}
      onClose={onClose}
    />
  );
}
