// "Save view": a name, and whether the team shares it. A guest keeps personal views only, so the switch is not offered.
import { MAX_VIEW_NAME_LENGTH } from '@torch/shared/views';
import { useId, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';

export function SaveViewDialog({
  role,
  initialName,
  onSave,
  onClose,
}: {
  role: 'owner' | 'admin' | 'member' | 'guest';
  initialName: string;
  /** Saves it; rejects with the refusal of the server, which the dialog shows. */
  onSave: (name: string, shared: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const nameId = useId();
  const [name, setName] = useState(initialName);
  const [shared, setShared] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const canShare = role !== 'guest';

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) return setProblem(t('views.dialog.nameRequired'));
    if (trimmed.length > MAX_VIEW_NAME_LENGTH) return setProblem(t('views.dialog.nameTooLong'));
    setProblem(null);
    setSaving(true);
    try {
      await onSave(trimmed, canShare && shared);
      onClose();
    } catch (failure) {
      setProblem(mutationErrorMessage(locale, failure));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={t('views.dialog.title')}>
      <form
        className="save-view"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="save-view__field">
          <label htmlFor={nameId}>{t('views.dialog.name')}</label>
          <Input
            id={nameId}
            autoFocus
            value={name}
            placeholder={t('views.dialog.namePlaceholder')}
            invalid={problem !== null}
            onChange={(event) => {
              setName(event.target.value);
              if (problem) setProblem(null);
            }}
          />
        </div>
        {canShare ? (
          <label className="save-view__share">
            <input
              type="checkbox"
              role="switch"
              aria-checked={shared}
              checked={shared}
              aria-label={t('views.dialog.shared')}
              onChange={(event) => setShared(event.target.checked)}
            />
            <span>
              {t('views.dialog.shared')}
              <small>{t('views.dialog.sharedHint')}</small>
            </span>
          </label>
        ) : null}
        {problem ? (
          <p className="issues__error" role="alert">
            {problem}
          </p>
        ) : null}
        <div className="dialog__actions">
          <Button type="button" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={saving}>
            {t('views.dialog.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
