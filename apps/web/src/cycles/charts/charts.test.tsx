// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CycleStats, CycleStatsDay } from '@torch/shared/planning/cycle-stats';
import { afterEach, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../../design/locale.tsx';
import { BurnChart } from './BurnChart.tsx';
import { ScopeChart } from './ScopeChart.tsx';
import { buildSeries } from './series.ts';

const day = (d: string, scope: number, completed: number): CycleStatsDay => ({
  day: d,
  scope,
  completed,
  scopeCount: scope,
  completedCount: completed,
});
const stats: CycleStats = {
  cycleId: 'c1',
  unit: 'points',
  days: [day('2027-03-22', 10, 0), day('2027-03-23', 12, 3), day('2027-03-24', 12, 5)],
  summary: {
    scopeAtStart: 10,
    added: 2,
    removed: 0,
    completed: 5,
    rolledOverIn: 0,
    rolledOverOut: 0,
    remaining: 7,
  },
  byState: [],
};
const series = buildSeries(
  stats,
  { starts_at: '2027-03-21T23:00:00Z', ends_at: '2027-03-28T22:00:00Z' },
  'Europe/Rome',
  'points',
);

const wrap = (node: React.ReactNode, locale: 'en' | 'it' = 'en') => (
  <LocaleProvider locale={locale}>{node}</LocaleProvider>
);
afterEach(cleanup);

describe.each([
  ['ScopeChart', ScopeChart, 'Scope started at 10 points and is 12 points now; 5 points done.'],
  ['BurnChart', BurnChart, '7 of 12 points remaining; an even pace would leave'],
] as const)('%s', (_name, Chart, sentence) => {
  it('has a text alternative: a summary sentence names the chart', () => {
    render(wrap(<Chart series={series} unit="points" />));
    const figure = screen.getByRole('figure');
    expect(within(figure).getByRole('img')).toHaveAccessibleName(expect.stringContaining(sentence));
    expect(figure).toHaveTextContent(sentence);
  });

  it('keeps the data table behind a toggle', async () => {
    render(wrap(<Chart series={series} unit="points" />));
    expect(screen.queryByRole('table')).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Show data table' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(1 + 3);
    expect(screen.getByRole('button', { name: 'Hide data table' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('writes the unit in the language of the page', () => {
    render(
      wrap(
        <Chart
          series={buildSeries(
            stats,
            { starts_at: '2027-03-21T23:00:00Z', ends_at: '2027-03-28T22:00:00Z' },
            'Europe/Rome',
            'count',
          )}
          unit="count"
        />,
        'it',
      ),
    );
    expect(screen.getByRole('figure')).toHaveTextContent('issue');
  });

  it('draws with design tokens only, never a literal colour', () => {
    const { container } = render(wrap(<Chart series={series} unit="points" />));
    const used = [...container.querySelectorAll('[stroke], [fill]')].flatMap((el) => [
      el.getAttribute('stroke'),
      el.getAttribute('fill'),
    ]);
    for (const value of used) {
      if (!value || value === 'none') continue;
      expect(value, value).toMatch(/^var\(--[a-z-]+\)$/);
    }
  });
});
