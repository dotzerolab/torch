import { type ReactNode, useId, useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { type CycleSeries, columnX, type Plot } from './series.ts';

export const PLOT: Plot = { axisLength: 0, max: 0, width: 560, height: 170, left: 52, top: 12 };
const VIEW = { width: 640, height: 230 };

/** "Mar 22": a calendar day of the axis, named without a clock or a zone. */
export function useDayLabel(): (day: string) => string {
  const locale = useLocale();
  const format = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  return (day) => format.format(new Date(`${day}T00:00:00Z`));
}

/**
 * The frame both charts share: a figure with the drawing, a legend, the summary sentence that names the drawing for
 * assistive technology, and the same numbers as a table behind a toggle.
 */
export function ChartFrame({
  series,
  title,
  summary,
  legend,
  head,
  rows,
  children,
}: {
  series: CycleSeries;
  title: string;
  /** One sentence that says what the drawing shows. */
  summary: string;
  legend: { token: string; label: string; dashed?: boolean }[];
  /** The header cells of the table after "Day". */
  head: string[];
  /** One row per day that has numbers: its day and the cells after it. */
  rows: { day: string; cells: (string | number)[] }[];
  /** The lines, drawn inside the plot. */
  children: ReactNode;
}) {
  const t = useT();
  const ids = useId();
  const dayLabel = useDayLabel();
  const [table, setTable] = useState(false);
  const plot = { ...PLOT, axisLength: series.axis.length, max: series.max };
  const first = series.axis[0];
  const last = series.axis.at(-1);
  return (
    <figure className="cycle-chart" aria-labelledby={`${ids}-title`}>
      <figcaption className="cycle-chart__title" id={`${ids}-title`}>
        {title}
      </figcaption>
      <svg
        className="cycle-chart__svg"
        viewBox={`0 0 ${VIEW.width} ${VIEW.height}`}
        role="img"
        aria-label={summary}
        preserveAspectRatio="xMidYMid meet"
      >
        {series.ticks.map((tick) => {
          const y = PLOT.top + PLOT.height - (tick / series.max) * PLOT.height;
          return (
            <g key={tick}>
              <line
                x1={PLOT.left}
                x2={PLOT.left + PLOT.width}
                y1={y}
                y2={y}
                stroke="var(--grid-line)"
                strokeWidth={1}
              />
              <text x={PLOT.left - 8} y={y + 4} textAnchor="end" className="cycle-chart__tick">
                {tick}
              </text>
            </g>
          );
        })}
        {first ? (
          <text
            x={columnX(0, plot)}
            y={VIEW.height - 8}
            textAnchor="start"
            className="cycle-chart__tick"
          >
            {dayLabel(first)}
          </text>
        ) : null}
        {last && series.axis.length > 1 ? (
          <text
            x={columnX(series.axis.length - 1, plot)}
            y={VIEW.height - 8}
            textAnchor="end"
            className="cycle-chart__tick"
          >
            {dayLabel(last)}
          </text>
        ) : null}
        {children}
      </svg>
      <ul className="cycle-chart__legend">
        {legend.map((entry) => (
          <li key={entry.label}>
            <svg width="22" height="8" aria-hidden="true">
              <line
                x1="0"
                x2="22"
                y1="4"
                y2="4"
                stroke={`var(--${entry.token})`}
                strokeWidth={2.5}
                strokeDasharray={entry.dashed ? '4 3' : undefined}
              />
            </svg>
            {entry.label}
          </li>
        ))}
      </ul>
      <p className="cycle-chart__summary">{summary}</p>
      <Button
        size="sm"
        aria-expanded={table}
        aria-controls={`${ids}-table`}
        onClick={() => setTable((open) => !open)}
      >
        {table ? t('cycle.chart.table.hide') : t('cycle.chart.table.show')}
      </Button>
      {table ? (
        <div className="cycle-chart__table" id={`${ids}-table`}>
          <table>
            <caption className="visually-hidden">{title}</caption>
            <thead>
              <tr>
                <th scope="col">{t('cycle.chart.table.day')}</th>
                {head.map((cell) => (
                  <th key={cell} scope="col">
                    {cell}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.day}>
                  <th scope="row">{dayLabel(row.day)}</th>
                  {row.cells.map((cell, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: cells are a fixed row of numbers
                    <td key={index}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </figure>
  );
}
