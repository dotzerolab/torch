import type { CycleStats } from '@torch/shared/planning/cycle-stats';
import { useState } from 'react';
import { ApiError } from '../api.ts';
import { Badge } from '../design/components/Badge.tsx';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { useToast } from '../design/components/Toast.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { cycleName, cyclePhase } from '../issues/model/cycles.ts';
import type { SyncedCycle } from '../sync/collections.ts';
import type { ChartUnit, CycleSeries } from './charts/series.ts';
import { completeCycle, formatCycleDay } from './useCycles.ts';

function CompleteDialog({
  workspaceId,
  cycle,
  onDone,
  onClose,
}: {
  workspaceId: string;
  cycle: SyncedCycle;
  onDone: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = cycleName(cycle, t);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await completeCycle(workspaceId, cycle.id);
      toast.show({ message: t('cycle.complete.done', { name }) });
      onDone();
      onClose();
    } catch (failure) {
      setError(
        failure instanceof ApiError && failure.code === 'cycle_not_active'
          ? t('cycle.complete.notActive')
          : mutationErrorMessage(locale, failure),
      );
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('cycle.complete.title', { name })}
      description={t('cycle.complete.body')}
    >
      {error ? (
        <p className="form__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form__actions">
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" loading={busy} onClick={() => void confirm()}>
          {t('cycle.complete')}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * The top of a cycle's page: its name, phase and dates (in the team's zone), the numbers in words, the unit of the charts
 * and, for the active cycle, the button that completes it. A guest never sees the button; the server refuses them too.
 */
export function CycleHeader({
  workspaceId,
  cycle,
  zone,
  stats,
  series,
  unit,
  onUnit,
  canComplete,
  onCompleted,
}: {
  workspaceId: string;
  cycle: SyncedCycle;
  zone: string | null;
  stats: CycleStats | null;
  /** The numbers in the unit on screen; null before the first day. */
  series: CycleSeries | null;
  unit: ChartUnit;
  onUnit: (unit: ChartUnit) => void;
  canComplete: boolean;
  onCompleted: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [confirming, setConfirming] = useState(false);
  const phase = cyclePhase(cycle);
  const name = cycleName(cycle, t);
  const first = series?.scope[0]?.value;
  const now = series?.scope.at(-1)?.value;
  const done = series?.completed.at(-1)?.value;
  const showUnit = stats?.unit === 'points';
  return (
    <header className="cycle-head">
      <div className="cycle-head__row">
        <h1 className="cycle-head__title">{name}</h1>
        <Badge tone={phase === 'active' ? 'success' : undefined}>{t(`cycle.phase.${phase}`)}</Badge>
        {showUnit ? (
          <fieldset className="cycle-head__unit">
            <legend className="visually-hidden">{t('cycle.unit.group')}</legend>
            {(['points', 'count'] as const).map((choice) => (
              <Button
                key={choice}
                size="sm"
                aria-pressed={unit === choice}
                variant={unit === choice ? 'primary' : undefined}
                onClick={() => onUnit(choice)}
              >
                {t(`cycle.unit.${choice}`)}
              </Button>
            ))}
          </fieldset>
        ) : null}
        {canComplete ? (
          <Button onClick={() => setConfirming(true)}>{t('cycle.complete')}</Button>
        ) : null}
      </div>
      {zone ? (
        <p className="cycle-head__dates" data-testid="cycle-dates">
          {t('cycles.dates', {
            from: formatCycleDay(cycle.starts_at, zone, locale),
            to: formatCycleDay(cycle.ends_at, zone, locale),
          })}
        </p>
      ) : null}
      {stats && first !== undefined && now !== undefined && done !== undefined ? (
        <div className="cycle-head__summary" data-testid="cycle-summary">
          <p>
            {t('cycle.summary.line', {
              scope: String(first),
              now: String(now),
              done: String(done),
              remaining: String(now - done),
              unit: t(`cycle.unitWord.${unit}`),
            })}
          </p>
          <p>
            {t('cycle.summary.changes', {
              added: String(stats.summary.added),
              removed: String(stats.summary.removed),
              rolledIn: String(stats.summary.rolledOverIn),
              rolledOut: String(stats.summary.rolledOverOut),
            })}
          </p>
        </div>
      ) : null}
      {confirming ? (
        <CompleteDialog
          workspaceId={workspaceId}
          cycle={cycle}
          onDone={onCompleted}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </header>
  );
}
