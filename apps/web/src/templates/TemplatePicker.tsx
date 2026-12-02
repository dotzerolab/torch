// The "Template" choice of the create dialog: it lists the templates of the team and fills the draft with the one chosen
// (the dialog does that). It is not drawn for a team that has none.
import type { TemplateDto } from '@torch/shared/templates';
import { Select } from '../design/components/Select.tsx';
import { useT } from '../design/locale.tsx';

const NONE = 'none';

export function TemplatePicker({
  templates,
  selectedId,
  dropped,
  onPick,
}: {
  templates: readonly TemplateDto[];
  /** The template the draft was filled from, if the person chose one. */
  selectedId: string | null;
  /** Part of the chosen template could not be used (a state archived, a person gone): say so. */
  dropped: boolean;
  /** The chosen template's id, or null for "No template". */
  onPick: (templateId: string | null) => void;
}) {
  const t = useT();
  if (templates.length === 0) return null;
  return (
    <div className="create-issue__template">
      <Select
        label={t('templates.picker.label')}
        value={selectedId ?? NONE}
        onValueChange={(value) => onPick(value === NONE ? null : value)}
        options={[
          { value: NONE, label: t('templates.picker.none') },
          ...templates.map((template) => ({ value: template.id, label: template.name })),
        ]}
      />
      {dropped ? (
        <p className="create-issue__note" role="status">
          {t('templates.picker.dropped')}
        </p>
      ) : null}
    </div>
  );
}
