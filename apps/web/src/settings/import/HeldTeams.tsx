import { tn } from '@torch/shared/i18n';
import type { ImportState } from '@torch/shared/import-access';
import { useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { FinishDialog } from './FinishDialog.tsx';

type Enabled = Extract<ImportState, { enabled: true }>;

/**
 * The teams that are being moved, and the button that finishes the move. It is there whatever step the page is on, because the
 * hold is what the rest of the app shows. Finishing is off while a run goes on (the server refuses it too).
 */
export function HeldTeams({
  state,
  workspaceName,
  onFinish,
}: {
  state: Enabled;
  workspaceName: string;
  onFinish: (teamIds: string[]) => Promise<string[]>;
}) {
  const t = useT();
  const locale = useLocale();
  const [asking, setAsking] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const running =
    state.run?.status === 'queued' ||
    state.run?.status === 'running' ||
    state.run?.status === 'paused';
  if (state.heldTeams.length === 0 && state.hiddenHeldTeams === 0 && done === null) return null;

  return (
    <section className="settings-section import-held" data-testid="import-held">
      <h3 className="settings-section__title">{t('import.held.title')}</h3>
      {state.heldTeams.length > 0 ? (
        <>
          <p className="settings-note">{t('import.held.body')}</p>
          <ul className="import-held__teams">
            {state.heldTeams.map((team) => (
              <li key={team.id}>
                {team.name} <span className="checklist__key">{team.key}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {state.hiddenHeldTeams > 0 ? (
        <p className="settings-note">{tn(locale, 'import.held.hidden', state.hiddenHeldTeams)}</p>
      ) : null}
      {done ? (
        <p className="settings-note" role="status">
          {t('import.finish.done', { teams: done })}
        </p>
      ) : null}
      {state.heldTeams.length > 0 ? (
        <div className="form__actions">
          <Button disabled={running} onClick={() => setAsking(true)}>
            {t('import.held.finish')}
          </Button>
          {running ? <span className="settings-note">{t('import.held.busy')}</span> : null}
        </div>
      ) : null}
      <FinishDialog
        open={asking}
        workspaceName={workspaceName}
        teams={state.heldTeams}
        onClose={() => setAsking(false)}
        onFinish={async (ids) => {
          const finished = await onFinish(ids);
          const names = state.heldTeams
            .filter((team) => finished.includes(team.id))
            .map((team) => `${team.name} (${team.key})`);
          setDone(names.join(', '));
        }}
      />
    </section>
  );
}
