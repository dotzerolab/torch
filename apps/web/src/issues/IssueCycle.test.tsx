// @vitest-environment jsdom
// The cycle of an issue on the screens: the property of the panel, the chip of a row, the bulk change, the grouping, and
// the team that has no cycles (no control at all).
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import type { TeamData } from './data.ts';
import { IssuePanelView } from './IssuePanelView.tsx';
import { IssuesView } from './IssuesView.tsx';
import type { IssueRow } from './model/engine.ts';
import { makeCycleData, makeData, makeRow } from './testing.ts';
import { useViewState } from './useViewState.ts';

vi.mock('../settings/admin-api.ts', () => ({
  adminApi: { mentionCandidates: vi.fn(async () => ({ members: [] })) },
}));

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 900 });
});
afterEach(() => window.localStorage.clear());

function panel(data: TeamData, row = makeRow(3, { cycle_id: 'cy-now' })) {
  const onUpdate = vi.fn();
  const user = userEvent.setup();
  render(
    <LocaleProvider locale="en">
      <IssuePanelView
        row={row}
        data={data}
        teamName="Engineering"
        teamKey="ENG"
        meId="me"
        today="2026-12-22"
        variant="peek"
        description="Text"
        subscribed={false}
        error={null}
        onUpdate={onUpdate}
        onSaveDescription={vi.fn().mockResolvedValue(undefined)}
        onToggleSubscribe={vi.fn()}
        onSetArchived={vi.fn()}
        onCopy={vi.fn()}
        onClose={vi.fn()}
      />
    </LocaleProvider>,
  );
  return { user, onUpdate };
}

describe('the cycle in the issue panel', () => {
  it('shows the cycle of the issue and changes it from the picker, with the cycle id', async () => {
    const { user, onUpdate } = panel(makeCycleData());
    const props = screen.getByRole('group', { name: 'Properties' });
    const button = within(props).getByRole('button', { name: /Cycle/ });
    expect(button).toHaveTextContent('Cycle 2');
    await user.click(button);
    // The active and the upcoming cycles and "No cycle"; the completed one is not offered.
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No cycle',
      expect.stringContaining('Cycle 2'),
      expect.stringContaining('Cycle 3'),
    ]);
    await user.click(screen.getByRole('option', { name: /Cycle 3/ }));
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ cycleId: 'cy-next' });
  });

  it('"No cycle" takes the issue out of its cycle', async () => {
    const { user, onUpdate } = panel(makeCycleData());
    await user.click(
      within(screen.getByRole('group', { name: 'Properties' })).getByRole('button', {
        name: /Cycle/,
      }),
    );
    await user.click(screen.getByRole('option', { name: 'No cycle' }));
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ cycleId: null });
  });

  it('a team with cycles off shows no cycle control', () => {
    panel(makeData());
    const props = screen.getByRole('group', { name: 'Properties' });
    expect(within(props).queryByRole('button', { name: /Cycle/ })).toBeNull();
  });
});

type Update = (row: IssueRow, patch: unknown) => Promise<void>;

function Screen({
  rows,
  data,
  onBulkUpdate = async () => {},
}: {
  rows: IssueRow[];
  data: TeamData;
  onBulkUpdate?: Update;
}) {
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
          onBulkUpdate={onBulkUpdate as never}
          onBulkArchive={async () => {}}
        />
      </ToastProvider>
    </LocaleProvider>
  );
}

describe('the cycle in a list of issues', () => {
  beforeEach(() => window.history.replaceState({}, '', '/teams/ENG'));

  const rows = [
    makeRow(1, { cycle_id: 'cy-next' }),
    makeRow(2, { cycle_id: 'cy-now' }),
    makeRow(3, { cycle_id: null }),
  ];

  it('a row shows its cycle as a chip when the cycle property is on', () => {
    window.history.replaceState({}, '', '/teams/ENG?props=identifier,cycle');
    render(<Screen rows={rows} data={makeCycleData()} />);
    expect(within(screen.getByTestId('issue-1')).getByText('Cycle 3')).toBeInTheDocument();
    expect(within(screen.getByTestId('issue-2')).getByText('Cycle 2')).toBeInTheDocument();
    expect(within(screen.getByTestId('issue-3')).queryByText(/Cycle \d/)).toBeNull();
  });

  it('a team with cycles off shows no chip even when the address asks for the property', () => {
    window.history.replaceState({}, '', '/teams/ENG?props=identifier,cycle');
    render(<Screen rows={rows} data={makeData()} />);
    expect(screen.queryByText(/Cycle \d/)).toBeNull();
  });

  it('group by cycle lists the active cycle before the upcoming one, and "No cycle" last', () => {
    window.history.replaceState({}, '', '/teams/ENG?group=cycle');
    render(<Screen rows={rows} data={makeCycleData()} />);
    const headings = screen
      .getAllByRole('heading', { level: 2 })
      .map((heading) => heading.textContent ?? '');
    const order = ['Cycle 2', 'Cycle 3', 'No cycle'].map((name) =>
      headings.findIndex((text) => text.includes(name)),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('a team with cycles off falls back to the state grouping when the address asks for cycles', () => {
    window.history.replaceState({}, '', '/teams/ENG?group=cycle');
    render(<Screen rows={rows} data={makeData()} />);
    expect(screen.queryByText('No cycle')).toBeNull();
    expect(screen.getAllByText('Todo').length).toBeGreaterThan(0);
  });

  it('the bulk bar sets the cycle of every selected issue, one write each', async () => {
    const user = userEvent.setup();
    const onBulkUpdate = vi.fn(async () => {});
    render(<Screen rows={rows} data={makeCycleData()} onBulkUpdate={onBulkUpdate} />);
    await user.keyboard('jxjx');
    const bar = screen.getByRole('toolbar', { name: 'Change the selected issues' });
    await user.click(within(bar).getByRole('button', { name: 'Cycle' }));
    await user.click(screen.getByRole('option', { name: /Cycle 2/ }));
    await waitFor(() => expect(onBulkUpdate).toHaveBeenCalledTimes(2));
    expect(onBulkUpdate).toHaveBeenCalledWith(expect.anything(), { cycleId: 'cy-now' });
  });

  it('the bulk bar has no cycle button for a team with cycles off', async () => {
    const user = userEvent.setup();
    render(<Screen rows={rows} data={makeData()} />);
    await user.keyboard('jx');
    const bar = screen.getByRole('toolbar', { name: 'Change the selected issues' });
    expect(within(bar).queryByRole('button', { name: 'Cycle' })).toBeNull();
  });
});
