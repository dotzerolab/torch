// The line above a saved view: its name, whether it is shared, and, once the person has changed the filter or the display
// options, "Modified" with Save (for who may change the view) and Save as new.
import type { SavedViewDto } from '@torch/shared/views';
import { useState } from 'react';
import { Badge } from '../design/components/Badge.tsx';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';

export function SavedViewBar({
  view,
  modified,
  canEdit,
  canDelete,
  onSave,
  onSaveAsNew,
  onDelete,
}: {
  view: SavedViewDto;
  modified: boolean;
  /** The person may save changes to this view (its owner, or an owner or admin for a shared one; not a guest while it is shared). */
  canEdit: boolean;
  /** The person may delete this view (its owner, or an owner or admin for a shared one). */
  canDelete: boolean;
  onSave: () => Promise<void>;
  onSaveAsNew: () => void;
  onDelete: () => Promise<void>;
}) {
  const t = useT();
  const locale = useLocale();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await job();
    } catch (failure) {
      setProblem(mutationErrorMessage(locale, failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="view-bar" data-testid="view-bar">
      <h2 className="view-bar__name">{view.name}</h2>
      {view.shared ? <Badge>{t('views.shared')}</Badge> : null}
      {modified ? (
        <span className="view-bar__modified" data-testid="view-modified">
          {t('views.modified')}
        </span>
      ) : null}
      {modified && canEdit ? (
        <Button size="sm" variant="primary" loading={busy} onClick={() => void run(onSave)}>
          {t('views.saveChanges')}
        </Button>
      ) : null}
      {modified ? (
        <Button size="sm" onClick={onSaveAsNew}>
          {t('views.saveAsNew')}
        </Button>
      ) : null}
      <span className="view-bar__spacer" />
      {canDelete ? (
        <Button size="sm" variant="ghost" onClick={() => setAsking(true)}>
          {t('views.delete')}
        </Button>
      ) : null}
      {problem ? (
        <p className="issues__error" role="alert">
          {problem}
        </p>
      ) : null}
      <Dialog
        open={asking}
        onOpenChange={setAsking}
        title={t('views.delete.title')}
        description={t('views.delete.body', { name: view.name })}
      >
        <div className="dialog__actions">
          <Button onClick={() => setAsking(false)}>{t('common.cancel')}</Button>
          <Button
            variant="danger"
            onClick={() => {
              setAsking(false);
              void run(onDelete);
            }}
          >
            {t('views.delete.confirm')}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
