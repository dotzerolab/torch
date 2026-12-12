import { estimateOptions } from '@torch/shared/planning/estimates';
import type { TeamSettings } from '@torch/shared/planning/team-settings';
import { useMemo } from 'react';
import { useT } from '../../design/locale.tsx';
import { PropertyPicker } from './PropertyPicker.tsx';

const NONE = 'none';

/** The estimates of the team's scale (Fibonacci unless the team chose another); the server accepts 0 to 64 whatever it is. */
export function EstimatePicker({
  value,
  scale,
  onChange,
  onClose,
}: {
  value: number | null;
  scale: TeamSettings['estimateScale'];
  onChange: (estimate: number | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const options = useMemo(() => {
    const numbers: number[] = [...estimateOptions(scale)];
    // An estimate outside the scale stays visible, in its place, so the current value is not blank.
    if (value !== null && !numbers.includes(value)) numbers.push(value);
    numbers.sort((a, b) => a - b);
    return [
      { id: NONE, label: t('picker.estimate.none') },
      ...numbers.map((n) => ({ id: String(n), label: String(n) })),
    ];
  }, [value, scale, t]);
  return (
    <PropertyPicker
      label={t('picker.estimate')}
      options={options}
      selectedIds={[value === null ? NONE : String(value)]}
      filterable={false}
      onPick={(option) => onChange(option.id === NONE ? null : Number(option.id))}
      onClose={onClose}
    />
  );
}
