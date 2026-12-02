// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { IssuesView } from './IssuesView.tsx';
import type { IssueRow } from './model/engine.ts';
import { makeData, makeRow } from './testing.ts';
import { useViewState } from './useViewState.ts';

type Update = (row: IssueRow, patch: unknown) => Promise<void>;
type Archive = (row: IssueRow, archived: boolean) => Promise<void>;

function Screen({
  rows,
  onUpdate,
  onBulkUpdate,
  onBulkArchive,
}: {
  rows: IssueRow[];
  onUpdate: Update;
  onBulkUpdate: Update;
  onBulkArchive: Archive;
}) {
  const view = useViewState('t');
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <IssuesView
          rows={rows}
          data={makeData()}
          meId="me"
          today="2026-12-02"
          teamKey="ENG"
          teamName="Engineering"
          view={view}
          error={null}
          initialRect={{ width: 900, height: 600 }}
          onOpen={() => {}}
          onRename={() => {}}
          onUpdate={onUpdate as never}
          onBulkUpdate={onBulkUpdate as never}
          onBulkArchive={onBulkArchive}
        />
      </ToastProvider>
    </LocaleProvider>
  );
}

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 900 });
});
beforeEach(() => window.history.replaceState({}, '', '/teams/ENG'));
afterEach(() => window.localStorage.clear());

const bar = () => screen.queryByRole('toolbar', { name: 'Change the selected issues' });

function setup(rows: IssueRow[], over: { update?: Update; archive?: Archive } = {}) {
  const onBulkUpdate = vi.fn<Update>(over.update ?? (async () => {}));
  const onBulkArchive = vi.fn<Archive>(over.archive ?? (async () => {}));
  const onUpdate = vi.fn<Update>(async () => {});
  const user = userEvent.setup();
  render(
    <Screen
      rows={rows}
      onUpdate={onUpdate}
      onBulkUpdate={onBulkUpdate}
      onBulkArchive={onBulkArchive}
    />,
  );
  return { user, onUpdate, onBulkUpdate, onBulkArchive };
}

const three = () => [makeRow(1), makeRow(3), makeRow(5)];

describe('bulk edit', () => {
  it('shows the bar only while something is selected, with the count', async () => {
    const { user } = setup(three());

    expect(bar()).not.toBeInTheDocument();
    await user.keyboard('jx');
    await user.keyboard('jx');

    expect(bar()).toHaveTextContent('2 selected');
  });

  it('sets the priority of every selected issue, one write each, in order, and says how many changed', async () => {
    const { user, onBulkUpdate } = setup(three());
    await user.keyboard('jxjx');

    await user.click(within(bar() as HTMLElement).getByRole('button', { name: /Priority/ }));
    await user.click(within(screen.getByRole('listbox', { name: 'Priority' })).getByText('Urgent'));

    await waitFor(() => expect(onBulkUpdate).toHaveBeenCalledTimes(2));
    expect(onBulkUpdate.mock.calls.map(([row]) => row.id)).toEqual(['i1', 'i3']);
    for (const call of onBulkUpdate.mock.calls) expect(call[1]).toEqual({ priority: 1 });
    expect(await screen.findByText('Changed 2 of 2')).toBeInTheDocument();
  });

  it('keys act on the selection when there is one: p opens the bar picker, not the row picker', async () => {
    const { user, onBulkUpdate } = setup(three());
    await user.keyboard('jxjx');

    await user.keyboard('p');
    await user.click(within(screen.getByRole('listbox', { name: 'Priority' })).getByText('High'));

    await waitFor(() => expect(onBulkUpdate).toHaveBeenCalledTimes(2));
    expect(onBulkUpdate.mock.calls.map(([row]) => row.id)).toEqual(['i1', 'i3']);
  });

  it('with only the focused row selected the key still opens its own picker', async () => {
    const { user, onUpdate, onBulkUpdate } = setup(three());
    await user.keyboard('jx');

    await user.keyboard('p');
    await user.click(within(screen.getByRole('listbox', { name: 'Priority' })).getByText('Low'));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(onBulkUpdate).not.toHaveBeenCalled();
  });

  it('partial refusal reports N of M and "Show refused" selects the ones the server turned down', async () => {
    const { user } = setup(three(), {
      update: async (row) => {
        if (row.id === 'i3') throw new ApiError(403, 'forbidden', 'No');
      },
    });
    await user.keyboard('jxjxjx');
    expect(bar()).toHaveTextContent('3 selected');

    await user.click(within(bar() as HTMLElement).getByRole('button', { name: /Priority/ }));
    await user.click(within(screen.getByRole('listbox', { name: 'Priority' })).getByText('Urgent'));
    expect(await screen.findByText('Changed 2 of 3')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show refused' }));

    expect(bar()).toHaveTextContent('1 selected');
    expect(document.querySelector('[data-issue-id="i3"]')).toHaveAttribute('data-selected', 'true');
    expect(document.querySelector('[data-issue-id="i1"]')).not.toHaveAttribute('data-selected');
  });

  it('archived issues are skipped and counted as refused', async () => {
    const archived = makeRow(3, { archived_at: '2026-11-30T00:00:00Z' });
    window.history.replaceState({}, '', '/teams/ENG?archived=1');
    const { user, onBulkUpdate } = setup([makeRow(1), archived]);
    await user.keyboard('jxjx');

    await user.click(within(bar() as HTMLElement).getByRole('button', { name: /Priority/ }));
    await user.click(within(screen.getByRole('listbox', { name: 'Priority' })).getByText('High'));

    expect(await screen.findByText('Changed 1 of 2')).toBeInTheDocument();
    expect(onBulkUpdate.mock.calls.map(([row]) => row.id)).toEqual(['i1']);
  });

  it('archive sends one archive per selected issue that is not archived yet', async () => {
    const { user, onBulkArchive } = setup(three());
    await user.keyboard('jxjx');

    await user.click(within(bar() as HTMLElement).getByRole('button', { name: 'Archive' }));

    await waitFor(() => expect(onBulkArchive).toHaveBeenCalledTimes(2));
    expect(onBulkArchive.mock.calls.map(([row, archived]) => [row.id, archived])).toEqual([
      ['i1', true],
      ['i3', true],
    ]);
  });

  it('Clear empties the selection and hides the bar', async () => {
    const { user } = setup(three());
    await user.keyboard('jxjx');

    await user.click(within(bar() as HTMLElement).getByRole('button', { name: 'Clear selection' }));

    expect(bar()).not.toBeInTheDocument();
  });

  it('over 200 issues the bar says so and offers no change', async () => {
    // All in one state, so one section holds them and its checkbox selects every one.
    const many = Array.from({ length: 201 }, (_, i) => makeRow(i + 1, { state_id: 's1' }));
    const { user } = setup(many);

    for (const box of screen.getAllByRole('checkbox', { name: /^Select / })) {
      await user.click(box);
    }

    const toolbar = bar() as HTMLElement;
    expect(toolbar).toHaveTextContent('201 selected');
    expect(toolbar).toHaveTextContent('at most 200');
    expect(within(toolbar).getByRole('button', { name: /Priority/ })).toBeDisabled();
    expect(within(toolbar).getByRole('button', { name: 'Archive' })).toBeDisabled();
    expect(within(toolbar).getByRole('button', { name: 'Clear selection' })).toBeEnabled();
  });

  it('a row that waits for the server cannot be selected', async () => {
    const waiting: IssueRow = { ...makeRow(2), id: 'pending:k', identifier: '', pending: true };
    const { user } = setup([makeRow(1), waiting]);

    await user.click(document.querySelector('[data-issue-id="pending:k"]') as HTMLElement);
    expect(bar()).not.toBeInTheDocument();
    for (const box of screen.getAllByRole('checkbox', { name: /^Select / })) {
      await user.click(box);
    }

    expect(bar()).toHaveTextContent('1 selected');
  });
});
