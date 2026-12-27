// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { makeData, makeRow, STATES } from '../issues/testing.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { SyncedTeam, SyncedWorkflowState } from '../sync/collections.ts';

const shapesAsked: { kind: string }[] = [];
const ISSUES = { id: 'collection-of-issues' };
vi.mock('../sync/shapes.ts', () => ({
  useShape: (key: { kind: string }) => {
    shapesAsked.push(key);
    return ISSUES;
  },
}));

const TRIAGE_STATE: SyncedWorkflowState = {
  ...(STATES[0] as SyncedWorkflowState),
  id: 'st-triage',
  name: 'Triage',
  type: 'triage',
  position: 0,
};
const state = { rows: [] as ReturnType<typeof makeRow>[], ready: true };
vi.mock('../issues/data.ts', async () => ({
  useTeamData: () => makeData({ ...withTriageState() }),
  useIssueRows: () => ({ rows: state.rows, ready: state.ready }),
}));

function withTriageState() {
  const states = [TRIAGE_STATE, ...STATES];
  return {
    states,
    statesById: new Map(states.map((entry) => [entry.id, entry])),
  };
}

const api = vi.hoisted(() => ({
  sendTriage: vi.fn(),
  fetchTriageCounts: vi.fn(async () => []),
}));
vi.mock('./triage-api.ts', () => api);

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { TriageScreen } = await import('./TriageScreen.tsx');

const TEAM: SyncedTeam = {
  id: 't',
  workspace_id: 'w',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  cycles_enabled: false,
  triage_enabled: true,
  estimate_scale: 'fibonacci',
  moving_from: null,
};

const row = (n: number, extra: Parameters<typeof makeRow>[1] = {}) => ({
  ...makeRow(n, { state_id: 'st-triage', creator_id: 'm2', ...extra }),
  identifier: `ENG-${n}`,
});

function Screen({
  as: role = 'member',
  team = TEAM,
}: {
  as?: 'owner' | 'admin' | 'member' | 'guest';
  team?: SyncedTeam;
}) {
  const shell: ShellState = {
    workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
    teams: [team],
    teamsReady: true,
    team,
  };
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <ShellContext.Provider value={shell}>
          <TriageScreen />
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>
  );
}

const titles = () =>
  screen.queryAllByTestId(/^triage-title-/).map((element) => element.textContent);

beforeEach(() => {
  window.history.replaceState({}, '', '/teams/ENG/triage');
  state.rows = [
    row(1, { created_at: '2026-11-03T00:00:00Z' }),
    row(2, { created_at: '2026-11-01T00:00:00Z' }),
    row(3, { created_at: '2026-11-02T00:00:00Z' }),
    row(4, { state_id: 's1', created_at: '2026-10-01T00:00:00Z' }),
  ];
  state.ready = true;
  shapesAsked.length = 0;
  api.sendTriage.mockReset();
  api.sendTriage.mockResolvedValue(undefined);
  nav.navigate.mockClear();
});
afterEach(() => {
  cleanup();
});

describe('TriageScreen', () => {
  it('the queue shows only triage-type issues, oldest first', () => {
    render(<Screen />);

    expect(titles()).toEqual(['Issue 2', 'Issue 3', 'Issue 1']);
    expect(screen.getByText('3 issues waiting')).toBeTruthy();
    expect(
      screen.getByText('Reported by Bo Sample', { selector: '[data-testid="triage-reporter-i2"]' }),
    ).toBeTruthy();
  });

  it('a on a row accepts and the row leaves at once; the answer is awaited with the shape of the team', async () => {
    const user = userEvent.setup();
    let finish: () => void = () => {};
    api.sendTriage.mockReturnValue(new Promise<void>((done) => (finish = done)));
    render(<Screen />);

    await user.keyboard('a');

    expect(titles()).toEqual(['Issue 3', 'Issue 1']);
    expect(api.sendTriage).toHaveBeenCalledWith('w', 'i2', { action: 'accept' }, ISSUES);
    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('ENG-2 accepted.'));
    expect(titles()).toEqual(['Issue 3', 'Issue 1']);
  });

  it('a 409 puts the row back with a message that says what happened', async () => {
    const user = userEvent.setup();
    api.sendTriage.mockRejectedValue(new ApiError(409, 'not_in_triage', 'not in triage'));
    render(<Screen />);

    await user.keyboard('a');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('no longer in the triage queue');
    expect(titles()).toEqual(['Issue 2', 'Issue 3', 'Issue 1']);
  });

  it('a refusal the web has a text for is shown with that text; a lost connection says so', async () => {
    const user = userEvent.setup();
    api.sendTriage.mockRejectedValue(new ApiError(0, 'network', 'down'));
    render(<Screen />);

    await user.keyboard('a');

    expect((await screen.findByRole('alert')).textContent).toContain('Could not reach the server');
  });

  it('j and k move the current row, the first press only puts the keyboard on it; Enter opens it', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    const current = () =>
      screen.getAllByRole('listitem').find((item) => item.getAttribute('aria-current') === 'true');

    expect(current()?.getAttribute('data-testid')).toBe('triage-row-i2');
    await user.keyboard('j');
    expect(current()?.getAttribute('data-testid')).toBe('triage-row-i2');
    expect(document.activeElement).toBe(current());
    await user.keyboard('j');
    expect(current()?.getAttribute('data-testid')).toBe('triage-row-i3');
    await user.keyboard('jk');
    expect(current()?.getAttribute('data-testid')).toBe('triage-row-i3');
    await user.keyboard('{Enter}');

    expect(nav.navigate).toHaveBeenCalledWith('/issues/ENG-3');
  });

  it('Enter on a button of the bar presses the button; it does not open an issue', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    screen.getByRole('button', { name: /^Accept\s*A$/ }).focus();
    await user.keyboard('{Enter}');

    expect(api.sendTriage).toHaveBeenCalledWith('w', 'i2', { action: 'accept' }, ISSUES);
    expect(nav.navigate).not.toHaveBeenCalled();
  });

  it('after an action the keys act on the next row', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    await user.keyboard('a');
    await user.keyboard('a');

    expect(api.sendTriage.mock.calls.map((call) => call[1])).toEqual(['i2', 'i3']);
  });

  it('d asks for an optional comment and declines with it, from the keyboard alone', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    await user.keyboard('d');
    const dialog = await screen.findByRole('dialog', { name: 'Decline ENG-2' });
    await user.type(within(dialog).getByRole('textbox'), 'We do not plan this.');
    await user.keyboard('{Control>}{Enter}{/Control}');

    await waitFor(() =>
      expect(api.sendTriage).toHaveBeenCalledWith(
        'w',
        'i2',
        { action: 'decline', comment: 'We do not plan this.' },
        ISSUES,
      ),
    );
    expect(titles()).toEqual(['Issue 3', 'Issue 1']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('declining without a comment sends none', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    await user.keyboard('d');
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Decline issue' }));

    await waitFor(() =>
      expect(api.sendTriage).toHaveBeenCalledWith('w', 'i2', { action: 'decline' }, ISSUES),
    );
  });

  it('keys typed in the dialog do not act on the queue behind it', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    await user.keyboard('d');
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox'), 'ajkdm');
    await user.keyboard('{Escape}');

    expect(api.sendTriage).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(titles()).toEqual(['Issue 2', 'Issue 3', 'Issue 1']);
  });

  it('m opens a picker of the issues of the team (never the issue itself) and marks the chosen one as the original', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    await user.keyboard('m');
    const dialog = await screen.findByRole('dialog', { name: 'Mark ENG-2 as a duplicate of…' });
    await user.type(within(dialog).getByRole('searchbox'), 'issue');
    const results = within(dialog).getAllByRole('button', { name: /ENG-/ });

    expect(results.map((button) => button.textContent)).toEqual([
      'ENG-1 Issue 1',
      'ENG-3 Issue 3',
      'ENG-4 Issue 4',
    ]);
    await user.click(results[1] as HTMLElement);

    await waitFor(() =>
      expect(api.sendTriage).toHaveBeenCalledWith(
        'w',
        'i2',
        { action: 'duplicate', duplicateOfIssueId: 'i3' },
        ISSUES,
      ),
    );
    expect(titles()).toEqual(['Issue 3', 'Issue 1']);
  });

  it('Enter in the picker chooses the first match; a query with no match says so', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    await user.keyboard('m');
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('searchbox'), 'nothing like this');
    expect(within(dialog).getByText('No issue matches.')).toBeTruthy();
    await user.clear(within(dialog).getByRole('searchbox'));
    await user.type(within(dialog).getByRole('searchbox'), 'ENG-3{Enter}');

    await waitFor(() =>
      expect(api.sendTriage).toHaveBeenCalledWith(
        'w',
        'i2',
        { action: 'duplicate', duplicateOfIssueId: 'i3' },
        ISSUES,
      ),
    );
  });

  it('the buttons of a row do the same as the keys', async () => {
    const user = userEvent.setup();
    render(<Screen />);

    await user.click(screen.getByRole('button', { name: 'Accept ENG-3' }));

    expect(api.sendTriage).toHaveBeenCalledWith('w', 'i3', { action: 'accept' }, ISSUES);
  });

  it('adds no live shape: it reads the issues of its team and nothing else', () => {
    render(<Screen />);

    expect(shapesAsked.length).toBeGreaterThan(0);
    expect(new Set(shapesAsked.map((key) => key.kind))).toEqual(new Set(['issues']));
  });

  it('a guest has no queue: the screen sends them home and draws nothing', () => {
    const { container } = render(<Screen as="guest" />);

    expect(nav.navigate).toHaveBeenCalledWith('/', { replace: true });
    expect(titles()).toEqual([]);
    expect(container.querySelector('.triage')).toBeNull();
  });

  it('a team with triage off sends the person to the issues of the team', () => {
    render(<Screen team={{ ...TEAM, triage_enabled: false }} />);

    expect(nav.navigate).toHaveBeenCalledWith('/teams/ENG', { replace: true });
  });

  it('an empty queue says so', () => {
    state.rows = [row(4, { state_id: 's1' })];
    render(<Screen />);

    expect(screen.getByText('Nothing to triage')).toBeTruthy();
    expect(screen.queryAllByRole('listitem')).toEqual([]);
  });

  it('archived and queued-but-unsent issues are not in the queue', () => {
    state.rows = [
      row(1),
      row(2, { archived_at: '2026-11-05T00:00:00Z' }),
      { ...row(3), pending: true },
    ];
    render(<Screen />);

    expect(titles()).toEqual(['Issue 1']);
  });
});
