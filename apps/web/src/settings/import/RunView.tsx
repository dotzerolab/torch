import {
  IMPORT_RUN_PHASES,
  type ImportConnectAnswer,
  type ImportPhase,
  type ImportRunView,
} from '@torch/shared/import-access';
import { useId, useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ConnectStep } from './ConnectStep.tsx';
import { importErrorMessage } from './messages.ts';

const time = (locale: string, iso: string) =>
  new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(new Date(iso));

/**
 * A run that is queued, working or paused. The page shows where it is (the steps, a count, the files), says that leaving is fine,
 * and offers the one action that fits: for a run that lost its key, the field for a key of the same organization; for any run, a
 * cancel that says what stays.
 */
export function RunView({
  workspaceId,
  workspaceName,
  run,
  onCancel,
  onResumed,
}: {
  workspaceId: string;
  workspaceName: string;
  run: ImportRunView;
  /** Asks the server to cancel; a refusal is thrown and shown in the question. */
  onCancel: () => Promise<void>;
  /** A key was accepted: the run goes on, so the page reads its state again. */
  onResumed: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const ids = useId();
  const [asking, setAsking] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const phases: readonly ImportPhase[] = IMPORT_RUN_PHASES[run.kind];
  const current = phases.indexOf(run.phase);
  const { progress } = run;
  const needsKey =
    run.status === 'paused' &&
    (run.errorCode === 'unauthorized' || run.errorCode === 'key_expired');

  async function cancel() {
    setCanceling(true);
    setCancelError(null);
    try {
      await onCancel();
      setAsking(false);
    } catch (error) {
      setCancelError(importErrorMessage(locale, error));
    } finally {
      setCanceling(false);
    }
  }

  return (
    <div className="import-step import-run" data-testid="import-run" data-status={run.status}>
      <section className="settings-section" aria-labelledby={`${ids}-title`}>
        <h3 className="settings-section__title" id={`${ids}-title`}>
          {t(`import.run.title.${run.kind}`)}
        </h3>
        <p className="settings-note import-run__status" role="status">
          {t(`import.run.status.${run.status}`)}
        </p>
        <ol className="import-run__phases" aria-label={t('import.run.phases')}>
          {phases.map((phase, index) => (
            <li
              key={phase}
              className="import-run__phase"
              data-state={index < current ? 'done' : index === current ? 'current' : 'next'}
              aria-current={index === current ? 'step' : undefined}
            >
              {t(`import.phase.${phase}`)}
            </li>
          ))}
        </ol>
        <div className="import-run__progress">
          <progress
            max={progress.total ?? undefined}
            value={progress.total === null ? undefined : progress.done}
            aria-label={t(`import.phase.${run.phase}`)}
            aria-valuenow={progress.done}
            aria-valuemax={progress.total ?? undefined}
          />
          <span>
            {progress.total === null
              ? t('import.run.progress.open', { done: String(progress.done) })
              : t('import.run.progress', {
                  done: String(progress.done),
                  total: String(progress.total),
                })}
          </span>
        </div>
        {progress.files.ready + progress.files.pending + progress.files.failed > 0 ? (
          <p className="settings-note">
            {t('import.run.files', {
              ready: String(progress.files.ready),
              pending: String(progress.files.pending),
              failed: String(progress.files.failed),
            })}
          </p>
        ) : null}
        {progress.waitingUntil ? (
          <p className="settings-note">
            {t('import.run.waiting', { time: time(locale, progress.waitingUntil) })}
          </p>
        ) : null}
        {run.status === 'paused' && run.errorCode === 'retry' && run.retry ? (
          <p className="settings-note" data-testid="import-run-retry">
            {t('import.paused.retry', {
              attempt: String(run.retry.attempt),
              time: time(locale, run.retry.at),
            })}
          </p>
        ) : null}
        <p className="settings-note">{t('import.run.leave')}</p>
      </section>

      {needsKey ? (
        <section className="settings-section">
          <h3 className="settings-section__title">{t('import.resume.title')}</h3>
          <p className="settings-note">
            {t(`import.paused.${run.errorCode as 'unauthorized' | 'key_expired'}`)}
          </p>
          <ConnectStep
            workspaceId={workspaceId}
            workspaceName={workspaceName}
            variant="resume"
            onConnected={(_answer: ImportConnectAnswer) => onResumed()}
          />
        </section>
      ) : null}

      <div className="form__actions">
        <Button onClick={() => setAsking(true)}>{t('import.run.cancel')}</Button>
      </div>
      <ConfirmDialog
        open={asking}
        title={t(`import.run.cancel.${run.kind === 'import' ? 'import' : 'dry'}.title`)}
        description={t(`import.run.cancel.${run.kind === 'import' ? 'import' : 'dry'}.body`)}
        confirmLabel={t(`import.run.cancel.${run.kind === 'import' ? 'import' : 'dry'}.confirm`)}
        cancelLabel={t('import.run.keep')}
        danger
        busy={canceling}
        error={cancelError}
        onCancel={() => {
          setAsking(false);
          setCancelError(null);
        }}
        onConfirm={() => void cancel()}
      />
    </div>
  );
}
