// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { HandoffReport } from './types.ts';

const api = vi.hoisted(() => ({ fetchReport: vi.fn() }));
vi.mock('./api.ts', () => api);

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { ReportScreen } = await import('./ReportScreen.tsx');
const { reportQuery } = await import('./useReport.ts');

const shell = (role: 'member' | 'guest'): ShellState => ({
  workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
  teams: [],
  teamsReady: true,
  team: null,
});
const ANN = { id: 'ann', name: 'Ann Sender', handle: 'ann' };
const BOB = { id: 'bob', name: 'Bob Reader', handle: 'bob' };

const REPORT: HandoffReport = {
  period: { from: '2026-01-05T00:00:00.000Z', until: '2026-01-12T00:00:00.000Z' },
  totals: { sent: 1234, recipientsReached: 2, done: 1, closedBySender: 0, open: 1, canceled: 0 },
  perPerson: [{ person: BOB, received: 2, done: 1, open: 1 }],
  perProject: [
    { project: 'q4', sent: 1, done: 1, open: 0 },
    { project: null, sent: 1, done: 0, open: 1 },
  ],
  toLookAt: [
    { handoffId: 'a', number: 1, title: 'Old one', reason: 'old', recipient: BOB },
    { handoffId: 'b', number: 2, title: 'Pushed one', reason: 'nudged', recipient: BOB },
    { handoffId: 'c', number: 3, title: 'Stuck one', reason: 'stuck', recipient: BOB },
  ],
  closed: [],
  sent: [
    {
      handoffId: 'a',
      number: 1,
      title: 'Old one',
      project: 'q4',
      sender: ANN,
      recipients: [BOB],
      at: '2026-01-06T10:00:00.000Z',
    },
  ],
};

function show(role: 'member' | 'guest' = 'member', locale: 'en' | 'it' = 'en') {
  return render(
    <LocaleProvider locale={locale}>
      <ShellContext.Provider value={shell(role)}>
        <ReportScreen />
      </ShellContext.Provider>
    </LocaleProvider>,
  );
}

beforeEach(() => {
  api.fetchReport.mockReset().mockResolvedValue(REPORT);
  nav.navigate.mockReset();
});
afterEach(() => cleanup());

describe('reportQuery', () => {
  it('builds the query of each form of the period', () => {
    expect(reportQuery({ kind: 'last_week' })).toBe('period=last_week');
    expect(reportQuery({ kind: 'this_week' })).toBe('period=this_week');
    expect(reportQuery({ kind: 'days', days: '14' })).toBe('period=days&days=14');
    expect(reportQuery({ kind: 'range', from: '2026-01-01', until: '2026-01-31' })).toBe(
      'from=2026-01-01&until=2026-01-31',
    );
  });

  it('is null for what the server would refuse', () => {
    for (const days of ['0', '367', '1.5', '', 'abc', '-3']) {
      expect(reportQuery({ kind: 'days', days }), days).toBeNull();
    }
    expect(reportQuery({ kind: 'days', days: '366' })).toBe('period=days&days=366');
    expect(reportQuery({ kind: 'range', from: '', until: '2026-01-31' })).toBeNull();
    expect(reportQuery({ kind: 'range', from: '2026-02-01', until: '2026-01-31' })).toBeNull();
    expect(reportQuery({ kind: 'range', from: '2026-01-01', until: '2027-01-02' })).toBeNull();
    expect(reportQuery({ kind: 'range', from: '2026-02-30', until: '2026-03-01' })).toBeNull();
    expect(reportQuery({ kind: 'range', from: '2026-01-01', until: '2026-12-31' })).not.toBeNull();
  });
});

describe('the report screen', () => {
  it('opens on last week and shows the numbers as tables, no narrative', async () => {
    show();
    await waitFor(() => expect(api.fetchReport).toHaveBeenCalledWith('w', 'period=last_week'));
    const totals = await screen.findByRole('table', { name: 'Totals' });
    expect(within(totals).getByRole('row', { name: /Sent/ })).toHaveTextContent('1,234');
    expect(within(totals).getByRole('row', { name: /Done/ })).toHaveTextContent('1');
    const people = screen.getByRole('table', { name: 'Per person' });
    expect(within(people).getByText('Bob Reader')).toBeTruthy();
    const projects = screen.getByRole('table', { name: 'Per project' });
    expect(within(projects).getByText('q4')).toBeTruthy();
    expect(within(projects).getByText('No project')).toBeTruthy();
  });

  it('formats numbers in the language of the page', async () => {
    api.fetchReport.mockResolvedValue({ ...REPORT, totals: { ...REPORT.totals, sent: 12345 } });
    show('member', 'it');
    const totals = await screen.findByRole('table', { name: 'Totali' });
    expect(
      within(totals)
        .getAllByRole('row')
        .some((row) => row.textContent?.includes('12.345')),
    ).toBe(true);
  });

  it('the report period selector builds the right query', async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole('table', { name: 'Totals' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Period' }), 'this_week');
    await waitFor(() => expect(api.fetchReport).toHaveBeenLastCalledWith('w', 'period=this_week'));

    await user.selectOptions(screen.getByRole('combobox', { name: 'Period' }), 'days');
    const days = screen.getByRole('spinbutton', { name: 'Days' });
    await user.clear(days);
    await user.type(days, '14');
    await waitFor(() =>
      expect(api.fetchReport).toHaveBeenLastCalledWith('w', 'period=days&days=14'),
    );

    await user.selectOptions(screen.getByRole('combobox', { name: 'Period' }), 'range');
    await user.type(screen.getByLabelText('From'), '2026-01-01');
    await user.type(screen.getByLabelText('Until'), '2026-01-31');
    await waitFor(() =>
      expect(api.fetchReport).toHaveBeenLastCalledWith('w', 'from=2026-01-01&until=2026-01-31'),
    );
  });

  it('asks nothing for a period that is not valid, and says why', async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole('table', { name: 'Totals' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Period' }), 'days');
    const days = screen.getByRole('spinbutton', { name: 'Days' });
    api.fetchReport.mockClear();
    fireEvent.change(days, { target: { value: '400' } });
    expect(screen.getByText('Enter a whole number of days from 1 to 366.')).toBeTruthy();
    expect(api.fetchReport).not.toHaveBeenCalled();
  });

  it('to look at shows the reason text for old, nudged, stuck', async () => {
    show();
    const table = await screen.findByRole('table', { name: 'To look at' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Old one');
    expect(rows[0]).toHaveTextContent('Open for 7 days or more');
    expect(rows[1]).toHaveTextContent('Nudged 3 times or more');
    expect(rows[2]).toHaveTextContent('Working for 3 days with no change');
    expect(rows[2]).toHaveTextContent('Bob Reader');
  });

  it('lists what was sent in the period, with its project and people', async () => {
    show();
    const sent = await screen.findByRole('table', { name: 'Sent in the period' });
    expect(within(sent).getByText('Old one')).toBeTruthy();
    expect(within(sent).getByText('Ann Sender')).toBeTruthy();
  });

  it('a guest has no report: the route redirects to the Inbox without asking', () => {
    show('guest');
    expect(nav.navigate).toHaveBeenCalledWith('/inbox', { replace: true });
    expect(api.fetchReport).not.toHaveBeenCalled();
  });

  it('prints through the browser', async () => {
    const user = userEvent.setup();
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    show();
    await user.click(await screen.findByRole('button', { name: 'Print' }));
    expect(print).toHaveBeenCalled();
  });
});
