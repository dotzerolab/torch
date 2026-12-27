import type { ReactNode } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { Dialog } from '../../design/components/Dialog.tsx';
import { useT } from '../../design/locale.tsx';

/**
 * The question every step that changes a whole workspace goes through. Cancel comes first and takes the focus when the dialog
 * opens, so Enter or Space never confirms by accident; the button that does it comes last and says what it does. A refusal is
 * shown inside, and the dialog stays open.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  danger = false,
  confirmDisabled = false,
  busy = false,
  error = null,
  children,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel: string;
  /** What the button that goes back says; "Cancel" when the question is not about cancelling something. */
  cancelLabel?: string;
  danger?: boolean;
  /** Nothing to confirm yet (nothing chosen in the question). */
  confirmDisabled?: boolean;
  busy?: boolean;
  error?: string | null;
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
      title={title}
      description={description}
    >
      {children}
      {error ? (
        <p className="form__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form__actions">
        {/* The question may open with fields before the buttons: Cancel still takes the focus, so Enter never confirms. */}
        <Button autoFocus onClick={onCancel} disabled={busy}>
          {cancelLabel ?? t('common.cancel')}
        </Button>
        <Button
          variant={danger ? 'danger' : 'primary'}
          loading={busy}
          disabled={confirmDisabled}
          onClick={onConfirm}
          data-testid="confirm-import-step"
        >
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
