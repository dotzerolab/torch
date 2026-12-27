import { useState } from 'react';
import { useLocale, useT } from '../../design/locale.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { importErrorMessage } from './messages.ts';

type HeldTeam = { id: string; key: string; name: string };

/**
 * The question before a move is finished. It names the teams, says what changes (new issues are allowed, no other import into
 * the team is possible, and that cannot be undone) and starts with no team ticked: the person picks the teams they are done with.
 * Cancel comes first and takes the focus.
 */
export function FinishDialog({
  open,
  workspaceName,
  teams,
  onFinish,
  onClose,
}: {
  open: boolean;
  workspaceName: string;
  teams: HeldTeam[];
  /** Finishes the move of these teams; a refusal is thrown and shown inside. */
  onFinish: (teamIds: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await onFinish(chosen);
      setChosen([]);
      onClose();
    } catch (failure) {
      setError(importErrorMessage(locale, failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConfirmDialog
      open={open}
      title={t('import.finish.title', { workspace: workspaceName })}
      description={t('import.finish.body')}
      confirmLabel={t('import.finish.confirm')}
      danger
      busy={busy}
      error={error}
      confirmDisabled={chosen.length === 0}
      onCancel={() => {
        setChosen([]);
        setError(null);
        onClose();
      }}
      onConfirm={() => void confirm()}
    >
      <fieldset className="form__row form__fieldset">
        <legend className="form__label">{t('import.finish.which')}</legend>
        <ul className="checklist">
          {teams.map((team) => (
            <li key={team.id}>
              <label className="checklist__item">
                <input
                  type="checkbox"
                  checked={chosen.includes(team.id)}
                  onChange={(event) =>
                    setChosen((current) =>
                      event.target.checked
                        ? [...current, team.id]
                        : current.filter((id) => id !== team.id),
                    )
                  }
                />
                <span>{team.name}</span>
                <span className="checklist__key">{team.key}</span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
    </ConfirmDialog>
  );
}
