import { useT } from '../../design/locale.tsx';
import { ChartFrame, PLOT } from './ChartFrame.tsx';
import {
  CHART_TOKENS,
  type ChartUnit,
  type CycleSeries,
  evenPaceAt,
  polylinePoints,
} from './series.ts';

/** What is left to do each day against an even pace from the first scope to zero on the last day. */
export function BurnChart({ series, unit }: { series: CycleSeries; unit: ChartUnit }) {
  const t = useT();
  const word = t(`cycle.unitWord.${unit}`);
  const latest = series.remaining.at(-1);
  const scope = series.scope.at(-1)?.value ?? 0;
  const even = latest ? evenPaceAt(series, latest.x) : null;
  const plot = { ...PLOT, axisLength: series.axis.length, max: series.max };
  return (
    <ChartFrame
      series={series}
      title={t('cycle.chart.burn.title')}
      summary={t('cycle.chart.burn.summary', {
        remaining: String(latest?.value ?? 0),
        scope: String(scope),
        even: String(even ?? 0),
        unit: word,
      })}
      legend={[
        { token: CHART_TOKENS.remaining, label: t('cycle.chart.legend.remaining') },
        { token: CHART_TOKENS.ideal, label: t('cycle.chart.legend.even'), dashed: true },
      ]}
      head={[t('cycle.chart.legend.remaining'), t('cycle.chart.legend.even')]}
      rows={series.remaining.map((point) => ({
        day: point.day,
        cells: [point.value, evenPaceAt(series, point.x) ?? '–'],
      }))}
    >
      {series.ideal.length > 0 ? (
        <polyline
          points={polylinePoints(series.ideal, plot)}
          fill="none"
          stroke={`var(--${CHART_TOKENS.ideal})`}
          strokeWidth={2}
          strokeDasharray="5 4"
        />
      ) : null}
      <polyline
        points={polylinePoints(series.remaining, plot)}
        fill="none"
        stroke={`var(--${CHART_TOKENS.remaining})`}
        strokeWidth={2.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </ChartFrame>
  );
}
