// biome-ignore-all lint/a11y/useSemanticElements: the timeline is a windowed grid of divs: a table would need every row in the page
// biome-ignore-all lint/a11y/useFocusableInteractive: rows and cells take no focus; the grid does, and names the active row
import { memo } from 'react';
import { useLocale, useT } from '../design/locale.tsx';
import type { RoadmapScale, RoadmapTick } from './layout.ts';
import { HEAD_H, LEFT_W } from './useRoadmapState.ts';

/** The axis: one label per tick, in the viewer's language and zone. */
export const TimelineHeader = memo(function TimelineHeader({
  ticks,
  scale,
  width,
}: {
  ticks: readonly RoadmapTick[];
  scale: RoadmapScale;
  width: number;
}) {
  const t = useT();
  const locale = useLocale();
  const label = (date: Date): string => {
    if (scale === 'quarter') {
      return t('roadmap.quarter', {
        n: String(Math.floor(date.getMonth() / 3) + 1),
        year: String(date.getFullYear()),
      });
    }
    if (scale === 'month') {
      return new Intl.DateTimeFormat(locale, {
        month: 'short',
        ...(date.getMonth() === 0 ? { year: 'numeric' as const } : {}),
      }).format(date);
    }
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(date);
  };
  return (
    <div
      role="row"
      aria-rowindex={1}
      className="roadmap__head"
      style={{ height: HEAD_H, width: LEFT_W + width }}
    >
      <div role="columnheader" className="roadmap__corner" style={{ width: LEFT_W }}>
        {t('roadmap.col.project')}
      </div>
      <div role="columnheader" className="roadmap__axis" style={{ width }}>
        <span className="visually-hidden">{t('roadmap.col.timeline')}</span>
        {ticks.map((tick) => (
          <span
            key={tick.date.getTime()}
            className="roadmap__tick"
            data-major={tick.major ? 'true' : undefined}
            style={{ left: tick.x }}
            aria-hidden="true"
          >
            {label(tick.date)}
          </span>
        ))}
      </div>
    </div>
  );
});
