// @vitest-environment jsdom
// The estimate on the screens follows the team's scale: the options of its picker, and nothing at all when it is off.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import type { TeamData } from './data.ts';
import { IssuePanelView } from './IssuePanelView.tsx';
import { IssuesView } from './IssuesView.tsx';
import type { IssueRow } from './model/engine.ts';
import { makeRow, makeScaleData } from './testing.ts';
import { useViewState } from './useViewState.ts';

vi.mock('../settings/admin-api.ts', () => ({
  adminApi: { mentionCandidates: vi.fn(async () => ({ members: [] })) },
}));

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 900 });
});
afterEach(() => window.localStorage.clear());

function panel(data: TeamData) {
  const user = userEvent.setup();
  render(
    <LocaleProvider locale="en">
      <IssuePanelView
        row={makeRow(3, { estimate: 4 })}
        data={data}
        teamName="Engineering"
        teamKey="ENG"
        meId="me"
        today="2026-12-22"
        variant="peek"
        description="Text"
        subscribed={false}
        error={null}
        onUpdate={vi.fn()}
        onSaveDescription={vi.fn().mockResolvedValue(undefined)}
        onToggleSubscribe={vi.fn()}
        onSetArchived={vi.fn()}
        onCopy={vi.fn()}
        onClose={vi.fn()}
      />
    </LocaleProvider>,
  );
  return { user };
}

const properties = () => screen.getByRole('group', { name: 'Properties' });

describe('the estimate in the issue panel', () => {
  it('offers the options of the team scale', async () => {
    const { user } = panel(makeScaleData('exponential'));
    await user.click(within(properties()).getByRole('button', { name: /Estimate/ }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No estimate',
      '0',
      '1',
      '2',
      '4',
      '8',
      '16',
      '32',
      '64',
    ]);
  });

  it('a team without a scale configured keeps the Fibonacci options, and a stored 4 still shows', async () => {
    const { user } = panel(makeScaleData('fibonacci'));
    const button = within(properties()).getByRole('button', { name: /Estimate/ });
    expect(button).toHaveTextContent('4');
    await user.click(button);
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No estimate',
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
      '8',
      '13',
      '21',
    ]);
  });

  it('off hides the picker and the property', () => {
    panel(makeScaleData('off'));
    expect(within(properties()).queryByRole('button', { name: /Estimate/ })).toBeNull();
  });
});

function Screen({ rows, data }: { rows: IssueRow[]; data: TeamData }) {
  const view = useViewState('t');
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <IssuesView
          rows={rows}
          data={data}
          meId="me"
          today="2026-12-22"
          teamKey="ENG"
          teamName="Engineering"
          view={view}
          error={null}
          initialRect={{ width: 900, height: 600 }}
          onOpen={() => {}}
          onRename={() => {}}
          onUpdate={() => {}}
        />
      </ToastProvider>
    </LocaleProvider>
  );
}

describe('the estimate in a list', () => {
  beforeEach(() => window.history.replaceState({}, '', '/teams/ENG?props=identifier,estimate'));
  const rows = [makeRow(1, { estimate: 5 })];

  it('shows the estimate of a row', () => {
    render(<Screen rows={rows} data={makeScaleData('fibonacci')} />);
    expect(
      within(screen.getByTestId('issue-1')).getByRole('button', { name: 'Estimate' }),
    ).toHaveTextContent('5');
  });

  it('off removes the estimate column and the estimate option of the display menu', async () => {
    const user = userEvent.setup();
    render(<Screen rows={rows} data={makeScaleData('off')} />);
    expect(
      within(screen.getByTestId('issue-1')).queryByRole('button', { name: 'Estimate' }),
    ).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Display' }));
    expect(screen.queryByRole('checkbox', { name: 'Estimate' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Estimate' })).toBeNull();
  });
});
