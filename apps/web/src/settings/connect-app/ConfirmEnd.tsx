import { useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { Dialog } from '../../design/components/Dialog.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { adminFailureMessage } from '../../errors.ts';

/** What a destructive button asks before it does anything. */
export type EndRequest = {
  /** The question, naming what ends. */
  title: string;
  /** What happens, and that it cannot be undone. */
  body: string;
  confirmLabel: string;
  /** Does it. A refusal is shown in the dialog, which then stays open. */
  run: () => Promise<void>;
};

/**
 * The confirmation every revoke and disconnect goes through: a dialog that names what ends, with Cancel first (it takes
 * the focus when the dialog opens, so Enter or Space never ends something by accident) and the destructive button last.
 */
export function ConfirmEnd({
  request,
  onClose,
}: {
  request: EndRequest | null;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (!request || busy) return;
    setBusy(true);
    setError(null);
    try {
      await request.run();
      onClose();
    } catch (failure) {
      setError(adminFailureMessage(locale, failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open && !busy) {
          setError(null);
          onClose();
        }
      }}
      title={request?.title ?? ''}
      description={request?.body}
    >
      {error ? (
        <p className="form__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form__actions">
        <Button onClick={onClose} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="danger"
          loading={busy}
          onClick={() => void confirm()}
          data-testid="confirm-end"
        >
          {request?.confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
