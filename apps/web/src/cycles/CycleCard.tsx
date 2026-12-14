import type { CycleStats } from '@torch/shared/planning/cycle-stats';
import { useT } from '../design/locale.tsx';
import { cycleName } from '../issues/model/cycles.ts';
import { navigate } from '../navigation.ts';
import type { SyncedCycle } from '../sync/collections.ts';
import { formatCycleDay, percentDone } from './useCycles.ts';

/**
 * One cycle of the list: its name and number, its dates in the team's zone and, for the active one, how far it is. The
 * progress comes from the stats of that one cycle; the other cards carry no bar.
 */
export function CycleCard({
  cycle,
  teamKey,
  zone,
  locale,
  stats,
}: {
  cycle: SyncedCycle;
  teamKey: string;
  /** The team's zone; the dates wait for it. */
  zone: string | null;
  locale: string;
  stats?: CycleStats | null;
}) {
  const t = useT();
  const href = `/teams/${encodeURIComponent(teamKey)}/cycles/${cycle.number}`;
  const name = cycleName(cycle, t);
  const percent = stats ? percentDone(stats) : null;
  return (
    <li className="cycle-card" data-testid={`cycle-card-${cycle.number}`}>
      <div className="cycle-card__head">
        <a
          className="cycle-card__name"
          href={href}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            navigate(href);
          }}
        >
          {name}
        </a>
        {cycle.name ? (
          <span className="cycle-card__number">
            {t('cycle.name', { number: String(cycle.number) })}
          </span>
        ) : null}
      </div>
      {zone ? (
        <p className="cycle-card__dates">
          {t('cycles.dates', {
            from: formatCycleDay(cycle.starts_at, zone, locale),
            to: formatCycleDay(cycle.ends_at, zone, locale),
          })}
        </p>
      ) : null}
      {stats && percent !== null ? (
        <div className="cycle-card__progress">
          <div
            className="cycle-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label={t('cycles.progress.label', { name })}
          >
            <span className="cycle-progress__fill" style={{ width: `${percent}%` }} />
          </div>
          <p className="cycle-card__percent">
            {t(stats.unit === 'points' ? 'cycles.progress.points' : 'cycles.progress.count', {
              percent: String(percent),
            })}
          </p>
        </div>
      ) : null}
    </li>
  );
}
