// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ImportState } from '@torch/shared/import-access';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api.ts';
import { LocaleProvider } from '../../design/locale.tsx';
import {
  connectAnswer,
  connection,
  emptyCounts,
  makeKey,
  OPS,
  options,
  report as reportOf,
  run,
  slowMocks,
  sourceTeam,
} from './fixtures.ts';

const api = vi.hoisted(() => ({
  fetchImportState: vi.fn(),
  connectToLinear: vi.fn(),
  disconnectFromLinear: vi.fn(),
  startImportRun: vi.fn(),
  fetchImportRun: vi.fn(),
  fetchImportNotes: vi.fn(),
  cancelImportRun: vi.fn(),
  finishImportMove: vi.fn(),
}));
vi.mock('./api.ts', () => api);
slowMocks(api);
vi.mock('../../comments/useMembers.ts', () => ({
  useMembers: () => ({ members: [], byId: new Map(), ready: true, nameOf: (id: string) => id }),
}));
const admin = vi.hoisted(() => ({ adminApi: { members: vi.fn() } }));
vi.mock('../admin-api.ts', () => admin);

const { ImportScreen } = await import('./ImportScreen.tsx');

const ENG = sourceTeam();
const workspace = { id: 'w1', name: 'Demo', slug: 'demo', memberId: 'm1', role: 'owner' as const };

const enabled = (
  over: Partial<Extract<ImportState, { enabled: true }>> = {},
): Extract<ImportState, { enabled: true }> => ({
  enabled: true,
  tlsChecksOff: false,
  connection: null,
  run: null,
  dryRun: null,
  heldTeams: [],
  hiddenHeldTeams: 0,
  ...over,
});

function show(locale: 'en' | 'it' = 'en') {
  render(
    <LocaleProvider locale={locale}>
      <ImportScreen workspace={workspace} />
    </LocaleProvider>,
  );
}

const reportTeam = {
  externalId: ENG.id,
  key: 'ENG',
  name: 'Engineering',
  private: false,
  effectivePrivate: false,
  blocked: false,
  members: 8,
  pending: 0,
};
const finishedDry = () =>
  run({ id: 'dry1', kind: 'dry_run', status: 'done', options: options({ teamIds: [ENG.id] }) });
const doneImport = (over: Parameters<typeof run>[0] = {}) =>
  run({
    id: 'imp1',
    kind: 'import',
    status: 'done',
    phase: 'close',
    dryRunId: 'dry1',
    options: options({ teamIds: [ENG.id], confirmExposure: true }),
    ...over,
  });

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  admin.adminApi.members.mockReset();
  admin.adminApi.members.mockResolvedValue({ members: [] });
  api.fetchImportNotes.mockResolvedValue({ notes: [], hidden: 0, nextCursor: null });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const stepOf = () => screen.getByRole('list', { name: 'Steps of the import' });
const currentStep = () => within(stepOf()).getByRole('listitem', { current: 'step' }).textContent;

describe('ImportScreen: when it is off or cannot send a key', () => {
  it('off without SECRETS_KEY: says so and offers nothing', async () => {
    api.fetchImportState.mockResolvedValue({ enabled: false });
    show();

    expect(await screen.findByText(/Importing is off on this server\./)).toBeInTheDocument();
    expect(screen.queryByLabelText('Linear API key')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Steps of the import' })).not.toBeInTheDocument();
  });

  it('certificate checks off: says so, and the key cannot be sent', async () => {
    api.fetchImportState.mockResolvedValue(enabled({ tlsChecksOff: true }));
    show();

    expect(await screen.findByText(/certificate checks turned off/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
  });

  it('shows a refusal of the first read in plain words', async () => {
    api.fetchImportState.mockRejectedValue(new ApiError(403, 'forbidden', 'developer text'));
    show();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Only owners and admins can import.',
    );
  });
});

describe('ImportScreen: connect, choose, check', () => {
  it('goes from the key to the teams to a check, and starts the check with the choice', async () => {
    api.fetchImportState.mockResolvedValueOnce(enabled()).mockResolvedValue(
      enabled({
        connection: connection(),
        run: run({
          id: 'dry1',
          kind: 'dry_run',
          status: 'running',
          phase: 'fetch',
          finishedAt: null,
        }),
      }),
    );
    api.connectToLinear.mockResolvedValue(connectAnswer([ENG, OPS]));
    api.startImportRun.mockResolvedValue({
      run: run({ id: 'dry1', status: 'queued', finishedAt: null }),
    });
    show();

    expect(await screen.findByLabelText('Linear API key')).toBeInTheDocument();
    expect(screen.getByText('The data will be imported into Demo.')).toBeInTheDocument();
    expect(currentStep()).toBe('Connect');
    await userEvent.type(screen.getByLabelText('Linear API key'), makeKey());
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByRole('heading', { name: 'Choose the teams' })).toBeInTheDocument();
    expect(currentStep()).toBe('Teams');
    await userEvent.click(screen.getByRole('checkbox', { name: /Engineering/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Check what would come over' }));

    await waitFor(() =>
      expect(api.startImportRun).toHaveBeenCalledWith('w1', {
        kind: 'dry_run',
        options: {
          teamIds: [ENG.id],
          privateTeamIds: [],
          emailOverrides: {},
          workspaceDocumentsTeamId: null,
          conflicts: 'keep_local',
          confirmExposure: false,
        },
      }),
    );
    expect(await screen.findByTestId('import-run')).toBeInTheDocument();
    expect(currentStep()).toBe('Check');
  });

  it('survives a reload: a run in progress is read from the server, with no key', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({
        connection: connection(),
        run: run({ kind: 'dry_run', status: 'running', phase: 'plan', finishedAt: null }),
      }),
    );
    show();

    expect(await screen.findByTestId('import-run')).toBeInTheDocument();
    expect(screen.queryByLabelText('Linear API key')).not.toBeInTheDocument();
  });

  it('says a refusal to start the check in plain words, with a way to sign in again', async () => {
    api.fetchImportState.mockResolvedValue(enabled());
    api.connectToLinear.mockResolvedValue(connectAnswer([ENG]));
    api.startImportRun.mockRejectedValue(new ApiError(403, 'sign_in_again', 'x'));
    show();

    await userEvent.type(await screen.findByLabelText('Linear API key'), makeKey());
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await userEvent.click(await screen.findByRole('checkbox', { name: /Engineering/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Check what would come over' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You signed in more than an hour ago.',
    );
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
  });
});

describe('ImportScreen: disconnecting', () => {
  it('asks first, says the key goes and what stays, with Cancel first, and then reads the state again', async () => {
    api.fetchImportState.mockResolvedValue(enabled({ connection: connection() }));
    api.disconnectFromLinear.mockResolvedValue(undefined);
    show();

    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));

    const dialog = await screen.findByRole('dialog', { name: 'Disconnect from Linear?' });
    expect(dialog).toHaveTextContent('What has already been imported stays here.');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(api.disconnectFromLinear).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));

    await waitFor(() => expect(api.disconnectFromLinear).toHaveBeenCalledWith('w1'));
  });
});

describe('ImportScreen: polling', () => {
  it('reads the state every 2 seconds while a run is going, and stops when it is over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const active = enabled({
      connection: connection(),
      run: run({ kind: 'dry_run', status: 'running', phase: 'fetch', finishedAt: null }),
    });
    api.fetchImportState.mockResolvedValue(active);
    show();
    await screen.findByTestId('import-run');
    const afterFirst = api.fetchImportState.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(api.fetchImportState.mock.calls.length).toBe(afterFirst + 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(api.fetchImportState.mock.calls.length).toBe(afterFirst + 2);

    api.fetchImportState.mockResolvedValue(
      enabled({ connection: connection(), run: finishedDry(), dryRun: finishedDry() }),
    );
    api.fetchImportRun.mockResolvedValue({
      run: finishedDry(),
      report: reportOf({ teams: [reportTeam] }),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    await screen.findByTestId('import-report');
    const settled = api.fetchImportState.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(api.fetchImportState.mock.calls.length).toBe(settled);
  });

  it('does not poll while nothing is running', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchImportState.mockResolvedValue(enabled());
    show();
    await screen.findByLabelText('Linear API key');
    const calls = api.fetchImportState.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(api.fetchImportState.mock.calls.length).toBe(calls);
  });
});

describe('ImportScreen: the report and the import', () => {
  it('shows the report of a finished check and starts the import that follows it', async () => {
    api.fetchImportState
      .mockResolvedValueOnce(
        enabled({ connection: connection(), run: finishedDry(), dryRun: finishedDry() }),
      )
      .mockResolvedValue(
        enabled({
          connection: connection(),
          run: doneImport({ status: 'running', finishedAt: null }),
        }),
      );
    api.fetchImportRun.mockResolvedValue({
      run: finishedDry(),
      report: reportOf({
        teams: [reportTeam],
        counts: {
          ...emptyCounts(),
          issue: { found: 3, create: 3, update: 0, same: 0, conflict: 0, skipped: 0 },
        },
      }),
    });
    api.startImportRun.mockResolvedValue({
      run: doneImport({ status: 'queued', finishedAt: null }),
    });
    show();

    expect(await screen.findByTestId('import-report')).toBeInTheDocument();
    expect(currentStep()).toBe('Check');
    await userEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(
      await screen.findByRole('dialog', { name: 'Import these teams into Demo?' }),
    ).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Import now' }));

    await waitFor(() =>
      expect(api.startImportRun).toHaveBeenCalledWith('w1', {
        kind: 'import',
        dryRunId: 'dry1',
        options: expect.objectContaining({
          teamIds: [ENG.id],
          conflicts: 'keep_local',
          confirmExposure: false,
        }),
      }),
    );
    expect(await screen.findByTestId('import-run')).toBeInTheDocument();
    expect(currentStep()).toBe('Import');
  });

  it('sends the confirmation of who will see what only when it was ticked', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({ connection: connection(), run: finishedDry(), dryRun: finishedDry() }),
    );
    api.fetchImportRun.mockResolvedValue({
      run: finishedDry(),
      report: reportOf({
        teams: [reportTeam],
        blockers: 1,
        exposure: [
          {
            teamExternalId: ENG.id,
            sees: ['m1'],
            extra: [{ memberId: 'm9', name: 'Guido Verdi', why: 'no_linear_account' }],
            pending: [],
          },
        ],
      }),
    });
    api.startImportRun.mockResolvedValue({
      run: doneImport({ status: 'queued', finishedAt: null }),
    });
    show();

    await screen.findByTestId('import-report');
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /I have read who will see what/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Import' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Import now' }));

    await waitFor(() =>
      expect(api.startImportRun).toHaveBeenCalledWith(
        'w1',
        expect.objectContaining({ options: expect.objectContaining({ confirmExposure: true }) }),
      ),
    );
  });

  it('shows what the server said when the import is refused, and stays on the report', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({ connection: connection(), run: finishedDry(), dryRun: finishedDry() }),
    );
    api.fetchImportRun.mockResolvedValue({
      run: finishedDry(),
      report: reportOf({ teams: [reportTeam] }),
    });
    api.startImportRun.mockRejectedValue(new ApiError(409, 'dry_run_needed', 'x'));
    show();

    await screen.findByTestId('import-report');
    await userEvent.click(screen.getByRole('button', { name: 'Import' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Import now' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Check again before importing.');
    expect(screen.getByTestId('import-report')).toBeInTheDocument();
  });

  it('collects addresses and a team made private, and starts one check for all of them', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({ connection: connection(), run: finishedDry(), dryRun: finishedDry() }),
    );
    api.fetchImportRun.mockResolvedValue({
      run: finishedDry(),
      report: reportOf({
        teams: [reportTeam],
        blockers: 1,
        exposure: [
          {
            teamExternalId: ENG.id,
            sees: ['m1'],
            extra: [{ memberId: 'm9', name: 'Guido Verdi', why: 'no_linear_account' }],
            pending: [],
          },
        ],
        people: [
          { externalId: 'u2', name: 'Nora New', how: 'new', active: false, mayJoinPrivate: false },
          { externalId: 'u3', name: 'Gus Guest', how: 'new', active: false, mayJoinPrivate: false },
        ],
        peopleTotal: 2,
      }),
    });
    api.startImportRun.mockResolvedValue({
      run: run({ id: 'dry2', status: 'queued', finishedAt: null }),
    });
    show();

    await screen.findByTestId('import-report');
    for (const [name, address] of [
      ['Nora New', 'nora@example.test'],
      ['Gus Guest', 'gus@example.test'],
    ] as const) {
      const row = screen.getByRole('row', { name: new RegExp(name) });
      await userEvent.type(within(row).getByRole('textbox'), address);
      await userEvent.click(within(row).getByRole('button', { name: 'Use this address' }));
    }
    await userEvent.click(screen.getByRole('button', { name: 'Make private here' }));
    expect(api.startImportRun).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Check again with 3 changes' }));

    await waitFor(() => expect(api.startImportRun).toHaveBeenCalledTimes(1));
    expect(api.startImportRun).toHaveBeenCalledWith('w1', {
      kind: 'dry_run',
      options: expect.objectContaining({
        teamIds: [ENG.id],
        privateTeamIds: [ENG.id],
        emailOverrides: { u2: 'nora@example.test', u3: 'gus@example.test' },
      }),
    });
  });
});

describe('ImportScreen: an import refused because of what the reader cannot see', () => {
  it('exposure_hidden tells that somebody of that team has to start the import', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({ connection: connection(), run: finishedDry(), dryRun: finishedDry() }),
    );
    api.fetchImportRun.mockResolvedValue({
      run: finishedDry(),
      report: reportOf({ teams: [reportTeam] }),
    });
    api.startImportRun.mockRejectedValue(new ApiError(409, 'exposure_hidden', 'x'));
    show();

    await screen.findByTestId('import-report');
    await userEvent.click(screen.getByRole('button', { name: 'Import' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Import now' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A team you cannot see has people who need to be confirmed. Somebody who is in that team has to start the import.',
    );
  });
});

describe('ImportScreen: cancel, ended and paused runs', () => {
  it('cancels a run after asking, and reads the state again', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({
        connection: connection(),
        run: run({ kind: 'dry_run', status: 'running', phase: 'fetch', finishedAt: null }),
      }),
    );
    api.cancelImportRun.mockResolvedValue({ run: run({ status: 'canceled' }) });
    show();

    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the check' }));

    await waitFor(() => expect(api.cancelImportRun).toHaveBeenCalledWith('w1', 'r1'));
    await waitFor(() => expect(api.fetchImportState.mock.calls.length).toBeGreaterThan(1));
  });

  it.each([
    ['gave_up', 'Five tries did not help, so the run stopped.'],
    ['blocked', 'The report holds a problem that stops the import.'],
    ['idle_expired', 'Nobody came back within a day, so the run was ended.'],
  ] as const)(
    'a check that ended with %s says why, and offers to start again',
    async (code, words) => {
      api.fetchImportState.mockResolvedValue(
        enabled({
          connection: connection(),
          run: run({ kind: 'dry_run', status: 'failed', errorCode: code }),
        }),
      );
      show();

      expect(await screen.findByText(new RegExp(words))).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Choose the teams again' })).toBeInTheDocument();
    },
  );

  // Codes of a run that stopped on its own: the person who started it lost the right, or what the plan counted on changed while
  // it was writing (nothing visible was written, so the way on is a new check).
  it.each([
    [
      'starter_changed',
      'The person who started this run is no longer an owner or an administrator, so it was stopped.',
    ],
    [
      'people_changed',
      'The people in this workspace changed while the import was writing: somebody took an address the import counted on, or a person it matched is gone. Nothing visible was written. Check again, then import.',
    ],
    [
      'team_changed',
      'A team no longer matches what the check found: its key, or the number of one of its issues, is already used here. What was already written stays. Read the report, then check again.',
    ],
  ])('an import that ended with %s says why in plain words', async (code, words) => {
    api.fetchImportState.mockResolvedValue(
      enabled({
        connection: connection(),
        run: run({ kind: 'import', status: 'failed', errorCode: code as never }),
      }),
    );
    show();

    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(screen.getByRole('button', { name: 'Choose the teams again' })).toBeInTheDocument();
  });

  it('a code it does not know yet is a plain "the run stopped"', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({
        connection: connection(),
        run: run({ kind: 'import', status: 'failed', errorCode: 'a_new_code' as never }),
      }),
    );
    show();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The run stopped. Start again to go on.',
    );
  });
});

describe('ImportScreen: after an import', () => {
  const afterImport = (over: Partial<Extract<ImportState, { enabled: true }>> = {}) =>
    enabled({
      connection: connection({ keyPresent: false }),
      run: doneImport({
        progress: {
          done: 9,
          total: 9,
          files: { ready: 2, pending: 3, failed: 1, bytes: 5 },
          waitingUntil: null,
        },
      }),
      heldTeams: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }],
      ...over,
    });
  const importedReport = () =>
    reportOf({
      teams: [reportTeam],
      counts: {
        ...emptyCounts(),
        issue: { found: 3, create: 3, update: 0, same: 0, conflict: 0, skipped: 0 },
      },
    });

  it('shows the report, the files still in Linear, and the ways to go on', async () => {
    api.fetchImportState.mockResolvedValue(afterImport());
    api.fetchImportRun.mockResolvedValue({ run: afterImport().run, report: importedReport() });
    show();

    expect(await screen.findByRole('heading', { name: 'The import finished' })).toBeInTheDocument();
    expect(currentStep()).toBe('Import');
    expect(
      screen.getByText('Files still in Linear: 4. Do not close Linear yet.'),
    ).toBeInTheDocument();
    expect(await screen.findByTestId('import-report')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again (new key)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Finish the move' })).toBeEnabled();
  });

  it('does not say the files are in Linear when they all arrived', async () => {
    const run2 = doneImport({
      progress: {
        done: 9,
        total: 9,
        files: { ready: 6, pending: 0, failed: 0, bytes: 5 },
        waitingUntil: null,
      },
    });
    api.fetchImportState.mockResolvedValue(afterImport({ run: run2 }));
    api.fetchImportRun.mockResolvedValue({ run: run2, report: importedReport() });
    show();

    await screen.findByRole('heading', { name: 'The import finished' });
    expect(screen.queryByText(/Do not close Linear yet/)).not.toBeInTheDocument();
  });

  it('"Check again" asks for a new key and keeps the teams of the last import ticked', async () => {
    api.fetchImportState.mockResolvedValue(afterImport());
    api.fetchImportRun.mockResolvedValue({ run: afterImport().run, report: importedReport() });
    api.connectToLinear.mockResolvedValue(connectAnswer([ENG, OPS]));
    show();

    await userEvent.click(await screen.findByRole('button', { name: 'Check again (new key)' }));
    await userEvent.type(await screen.findByLabelText('Linear API key'), makeKey());
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByRole('checkbox', { name: /Engineering/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Operations/ })).not.toBeChecked();
  });

  it('lists the people who have not joined, each with an Invite button that opens the invite form filled in', async () => {
    api.fetchImportState.mockResolvedValue(afterImport());
    api.fetchImportRun.mockResolvedValue({ run: afterImport().run, report: importedReport() });
    admin.adminApi.members.mockResolvedValue({
      members: [
        {
          id: 'm5',
          name: 'Nora New',
          email: 'nora@example.test',
          role: 'member',
          imported: true,
          deactivatedAt: '2026-12-01T00:00:00Z',
          handle: 'nora',
          locale: 'en',
          createdAt: '2026-12-01T00:00:00Z',
        },
        {
          id: 'm6',
          name: 'Joe Joined',
          email: 'joe@example.test',
          role: 'member',
          imported: false,
          deactivatedAt: null,
          handle: 'joe',
          locale: 'en',
          createdAt: '2026-12-01T00:00:00Z',
        },
      ],
    });
    show();

    const button = await screen.findByRole('button', { name: 'Invite Nora New' });
    expect(screen.queryByRole('button', { name: 'Invite Joe Joined' })).not.toBeInTheDocument();
    await userEvent.click(button);

    const address = new URL(window.location.href);
    expect(address.pathname).toBe('/settings/members');
    // The member's id, not the address: an address stays in the history of the browser.
    expect(address.searchParams.get('invite')).toBe('m5');
    expect(address.href).not.toContain('nora@example.test');
    expect(address.searchParams.get('teams')).toBe('ENG');
  });

  it('Finish the move asks first, names the teams, says that no other import is possible, and has Cancel first', async () => {
    api.fetchImportState.mockResolvedValue(afterImport());
    api.fetchImportRun.mockResolvedValue({ run: afterImport().run, report: importedReport() });
    api.finishImportMove.mockResolvedValue({ finished: ['t-eng'] });
    show();

    await userEvent.click(await screen.findByRole('button', { name: 'Finish the move' }));

    const dialog = await screen.findByRole('dialog', { name: 'Finish the move in Demo?' });
    expect(dialog).toHaveTextContent('No other import into these teams is possible');
    expect(dialog).toHaveTextContent('This cannot be undone.');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    const confirm = within(dialog).getByRole('button', { name: 'Finish the move' });
    // Nothing is chosen by default: a team must be ticked on purpose.
    expect(confirm).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Engineering/ }));
    expect(confirm).toBeEnabled();
    expect(api.finishImportMove).not.toHaveBeenCalled();
    await userEvent.click(confirm);

    await waitFor(() => expect(api.finishImportMove).toHaveBeenCalledWith('w1', ['t-eng']));
  });

  it('Cancel in the finish question finishes nothing', async () => {
    api.fetchImportState.mockResolvedValue(afterImport());
    api.fetchImportRun.mockResolvedValue({ run: afterImport().run, report: importedReport() });
    show();

    await userEvent.click(await screen.findByRole('button', { name: 'Finish the move' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.finishImportMove).not.toHaveBeenCalled();
  });

  it('says how many teams being moved are not shown, and offers no finish while a run is going', async () => {
    api.fetchImportState.mockResolvedValue(
      enabled({
        connection: connection(),
        run: run({ kind: 'import', status: 'running', phase: 'write', finishedAt: null }),
        heldTeams: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }],
        hiddenHeldTeams: 2,
      }),
    );
    show();

    expect(
      await screen.findByText('2 more teams being moved are not shown: you are not in them.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Finish the move' })).toBeDisabled();
    expect(screen.getByText('Wait for the run to end first.')).toBeInTheDocument();
  });
});

describe('ImportScreen in Italian', () => {
  it('speaks Italian', async () => {
    api.fetchImportState.mockResolvedValue(enabled());
    show('it');

    expect(await screen.findByLabelText('Chiave API di Linear')).toBeInTheDocument();
    expect(
      within(stepOfIt())
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Collega', 'Team', 'Verifica', 'Importa']);
  });
});

const stepOfIt = () => screen.getByRole('list', { name: "Passaggi dell'importazione" });
