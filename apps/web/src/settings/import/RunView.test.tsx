// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api.ts';
import { LocaleProvider } from '../../design/locale.tsx';
import { connectAnswer, makeKey, run, slowMocks } from './fixtures.ts';

const api = vi.hoisted(() => ({ connectToLinear: vi.fn() }));
vi.mock('./api.ts', () => api);
slowMocks(api);

const { RunView } = await import('./RunView.tsx');

type Props = Parameters<typeof RunView>[0];
function show(over: Partial<Props> = {}, locale: 'en' | 'it' = 'en') {
  const props: Props = {
    workspaceId: 'w1',
    workspaceName: 'Acme Foods',
    run: run({ kind: 'dry_run', status: 'running', phase: 'fetch', finishedAt: null }),
    onCancel: vi.fn(async () => {}),
    onResumed: vi.fn(),
    ...over,
  };
  render(
    <LocaleProvider locale={locale}>
      <RunView {...props} />
    </LocaleProvider>,
  );
  return props;
}

const running = (over: Parameters<typeof run>[0] = {}) =>
  run({ status: 'running', finishedAt: null, ...over });

beforeEach(() => {
  api.connectToLinear.mockReset();
});
afterEach(cleanup);

describe('RunView: progress', () => {
  it('lists the steps of a check (read, plan) and marks the one it is in', () => {
    show({
      run: running({
        kind: 'dry_run',
        phase: 'plan',
        progress: {
          done: 40,
          total: 100,
          files: { ready: 0, pending: 0, failed: 0, bytes: 0 },
          waitingUntil: null,
        },
      }),
    });

    const steps = screen.getByRole('list', { name: 'Steps' });
    expect(
      within(steps)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      expect.stringContaining('Reading Linear'),
      expect.stringContaining('Planning what to bring over'),
    ]);
    expect(within(steps).getByText('Planning what to bring over').closest('li')).toHaveAttribute(
      'aria-current',
      'step',
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '100');
    expect(screen.getByText('40 of 100')).toBeInTheDocument();
  });

  it('lists all six steps of an import', () => {
    show({ run: running({ kind: 'import', phase: 'write' }) });

    expect(
      within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem'),
    ).toHaveLength(6);
    expect(screen.getByRole('heading', { name: 'Importing' })).toBeInTheDocument();
  });

  it('shows a count with no total as "done so far", and the files while they are being copied', () => {
    show({
      run: running({
        kind: 'import',
        phase: 'files',
        progress: {
          done: 7,
          total: null,
          files: { ready: 3, pending: 5, failed: 1, bytes: 10 },
          waitingUntil: null,
        },
      }),
    });

    expect(screen.getByText('7 done so far')).toBeInTheDocument();
    expect(screen.getByText('Files: 3 copied, 5 to go, 1 failed')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar', { name: '' })).toBeDefined();
  });

  it('says when it waits for the limit of Linear, and that the person may leave', () => {
    show({
      run: running({
        progress: {
          done: 1,
          total: 9,
          files: { ready: 0, pending: 0, failed: 0, bytes: 0 },
          waitingUntil: '2026-12-25T10:30:00.000Z',
        },
      }),
    });

    expect(screen.getByText(/Linear's limit is reached\. The run goes on at/)).toBeInTheDocument();
    expect(
      screen.getByText(/You can leave this page: the run goes on by itself\./),
    ).toBeInTheDocument();
  });

  it('says a queued run is waiting to start', () => {
    show({ run: run({ status: 'queued', startedAt: null, finishedAt: null }) });

    expect(screen.getByText('Waiting to start…')).toBeInTheDocument();
  });
});

describe('RunView: cancel', () => {
  it('for a check says nothing was written, with Keep going first', async () => {
    const props = show();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    const dialog = await screen.findByRole('dialog', { name: 'Cancel this check?' });
    expect(dialog).toHaveTextContent('Nothing has been written here, so nothing stays.');
    expect(within(dialog).getByRole('button', { name: 'Keep going' })).toHaveFocus();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel the check' }));
    await waitFor(() => expect(props.onCancel).toHaveBeenCalledTimes(1));
  });

  it('for an import says what stays and that Linear is untouched', async () => {
    const props = show({ run: running({ kind: 'import', phase: 'write' }) });

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    const dialog = await screen.findByRole('dialog', { name: 'Cancel the import?' });
    expect(dialog).toHaveTextContent('What has already been written stays here.');
    expect(dialog).toHaveTextContent('Nothing changes in Linear.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep going' }));
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it('shows a refusal of the cancel inside the question, in plain words', async () => {
    show({
      onCancel: vi.fn(async () => {
        throw new ApiError(404, 'not_found', 'developer text');
      }),
    });

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the check' }));

    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(
      'This was not found. Reload the page and try again.',
    );
  });
});

describe('RunView: a key that sees less', () => {
  it('key_sees_less asks for the key of somebody who is in every team of the run, and keeps the field', async () => {
    api.connectToLinear.mockRejectedValue(new ApiError(409, 'key_sees_less', 'developer text'));
    const props = show({
      run: run({
        kind: 'import',
        status: 'paused',
        phase: 'write',
        errorCode: 'unauthorized',
        finishedAt: null,
      }),
    });

    await userEvent.type(screen.getByLabelText('Linear API key'), makeKey());
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This key does not see every team this run was started for. Use the key of somebody who is in all of them.',
    );
    expect(props.onResumed).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Linear API key')).toBeInTheDocument();
  });
});

describe('RunView: paused', () => {
  it.each([
    [
      'unauthorized',
      'Linear stopped accepting the key. Type a key of the same Linear organization to go on.',
    ],
    [
      'key_expired',
      'The key was removed after 24 hours. Type a key of the same Linear organization to go on.',
    ],
  ] as const)(
    '%s asks for a key of the same organization, and resumes the run with it',
    async (code, words) => {
      api.connectToLinear.mockResolvedValue(connectAnswer());
      const key = makeKey();
      const props = show({
        run: run({
          kind: 'import',
          status: 'paused',
          phase: 'write',
          errorCode: code,
          finishedAt: null,
        }),
      });

      expect(screen.getByText('Paused')).toBeInTheDocument();
      expect(screen.getByText(words)).toBeInTheDocument();
      await userEvent.type(screen.getByLabelText('Linear API key'), key);
      await userEvent.click(screen.getByRole('button', { name: 'Resume' }));

      await waitFor(() => expect(props.onResumed).toHaveBeenCalledTimes(1));
      expect(api.connectToLinear).toHaveBeenCalledWith('w1', key);
      expect(document.documentElement.outerHTML).not.toContain(key);
      // This is a key for the same run: no teams are offered.
      expect(JSON.stringify(vi.mocked(props.onResumed).mock.calls)).not.toContain(key);
    },
  );

  it('a retry says which try it was and when the next one starts, and asks for nothing', () => {
    show({
      run: run({
        kind: 'import',
        status: 'paused',
        phase: 'write',
        errorCode: 'retry',
        retry: { attempt: 2, at: '2026-12-25T10:05:00.000Z' },
        finishedAt: null,
      }),
    });

    expect(screen.getByText(/This was try 2 of 5; the next one starts at/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Linear API key')).not.toBeInTheDocument();
  });

  it('a paused run can still be canceled', () => {
    show({
      run: run({
        kind: 'import',
        status: 'paused',
        errorCode: 'retry',
        retry: { attempt: 1, at: '2026-12-25T10:05:00.000Z' },
        finishedAt: null,
      }),
    });

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });
});

describe('RunView in Italian', () => {
  it('speaks Italian', () => {
    show({ run: running({ kind: 'import', phase: 'write' }) }, 'it');

    expect(screen.getByRole('heading', { name: 'Importazione in corso' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Annulla' })).toBeInTheDocument();
  });
});
