import { useT } from '../../design/locale.tsx';
import { ChartFrame, PLOT } from './ChartFrame.tsx';
import { CHART_TOKENS, type ChartUnit, type CycleSeries, polylinePoints } from './series.ts';

/** Scope and completed work over the days of the cycle: how much was planned, how much is done. */
export function ScopeChart({ series, unit }: { series: CycleSeries; unit: ChartUnit }) {
  const t = useT();
  const word = t(`cycle.unitWord.${unit}`);
  const start = series.scope[0]?.value ?? 0;
  const now = series.scope.at(-1)?.value ?? 0;
  const done = series.completed.at(-1)?.value ?? 0;
  const plot = { ...PLOT, axisLength: series.axis.length, max: series.max };
  return (
    <ChartFrame
      series={series}
      title={t('cycle.chart.scope.title')}
      summary={t('cycle.chart.scope.summary', {
        start: String(start),
        now: String(now),
        done: String(done),
        unit: word,
      })}
      legend={[
        { token: CHART_TOKENS.scope, label: t('cycle.chart.legend.scope') },
        { token: CHART_TOKENS.completed, label: t('cycle.chart.legend.done') },
      ]}
      head={[t('cycle.chart.legend.scope'), t('cycle.chart.legend.done')]}
      rows={series.scope.map((point, index) => ({
        day: point.day,
        cells: [point.value, series.completed[index]?.value ?? 0],
      }))}
    >
      <polyline
        points={polylinePoints(series.scope, plot)}
        fill="none"
        stroke={`var(--${CHART_TOKENS.scope})`}
        strokeWidth={2.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <polyline
        points={polylinePoints(series.completed, plot)}
        fill="none"
        stroke={`var(--${CHART_TOKENS.completed})`}
        strokeWidth={2.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </ChartFrame>
  );
}
