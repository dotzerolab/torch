// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TemplateDto } from '@torch/shared/templates';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { makeData } from '../issues/testing.ts';
import type { SyncedTeam } from '../sync/collections.ts';

const mocks = vi.hoisted(() => ({
  api: {
    templates: vi.fn(),
    createTemplate: vi.fn(),
    updateTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    mentionCandidates: vi.fn(async () => ({ members: [] })),
  },
  teams: [] as SyncedTeam[],
}));
vi.mock('../settings/admin-api.ts', () => ({ adminApi: mocks.api }));
vi.mock('../shell/useTeams.ts', () => ({
  useTeams: () => ({ teams: mocks.teams, ready: true }),
}));
vi.mock('../issues/data.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../issues/data.ts')>()),
  useTeamData: () => makeData(),
}));

const { TemplatesPage } = await import('./TemplatesPage.tsx');
const { resetTemplates } = await import('./useTemplates.ts');

const ENG: SyncedTeam = {
  id: 't1',
  workspace_id: 'w1',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
};
const OPS: SyncedTeam = {
  id: 't2',
  workspace_id: 'w1',
  key: 'OPS',
  name: 'Operations',
  private: true,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
};

const workspace = (role: SessionWorkspace['role']): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'me',
  role,
});
const template = (id: string, name: string, over: Partial<TemplateDto> = {}): TemplateDto => ({
  id,
  teamId: 't1',
  name,
  fields: {},
  createdAt: '2026-12-02T09:00:00Z',
  updatedAt: '2026-12-02T09:00:00Z',
  ...over,
});

function setup(role: SessionWorkspace['role'] = 'admin') {
  const user = userEvent.setup();
  render(
    <LocaleProvider locale="en">
      <ToastProvider>
        <TemplatesPage workspace={workspace(role)} />
      </ToastProvider>
    </LocaleProvider>,
  );
  return { user };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTemplates();
  mocks.teams = [ENG, OPS];
  mocks.api.templates.mockImplementation(async (_ws: string, teamId: string) => ({
    templates:
      teamId === 't1'
        ? [
            template('a', 'Bug report', {
              fields: { title: 'Crash', description: 'Steps', priority: 2, dueInDays: 3 },
            }),
            template('b', 'Empty one'),
          ]
        : [],
  }));
});

afterEach(() => {
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

describe('TemplatesPage', () => {
  it('lists the templates of each team with the fields they hold', async () => {
    setup();

    const row = await screen.findByTestId('template-a');
    expect(within(row).getByText('Bug report')).toBeInTheDocument();
    expect(row).toHaveTextContent('Title, Description, Priority, Due date');
    expect(screen.getByTestId('template-b')).toHaveTextContent('Nothing preset');
    expect(screen.getByRole('heading', { name: /Engineering/ })).toBeInTheDocument();
    expect(await screen.findByText('No templates in this team yet.')).toBeInTheDocument();
    expect(mocks.api.templates).toHaveBeenCalledWith('w1', 't1');
    expect(mocks.api.templates).toHaveBeenCalledWith('w1', 't2');
  });

  it.each(['member', 'guest'] as const)(
    'shows a %s the no-access state and reads nothing',
    (role) => {
      setup(role);

      expect(screen.getByTestId('no-access')).toBeInTheDocument();
      expect(mocks.api.templates).not.toHaveBeenCalled();
    },
  );

  it('Edit opens the dialog on the template: its name, its fields, and Save changes the template', async () => {
    mocks.api.updateTemplate.mockResolvedValue({ template: template('a', 'Bug 2') });
    const { user } = setup();
    const row = await screen.findByTestId('template-a');

    await user.click(within(row).getByRole('button', { name: 'Edit' }));

    const dialog = screen.getByRole('dialog', { name: 'Edit template in Engineering' });
    const name = within(dialog).getByRole('textbox', { name: 'Template name' });
    expect(name).toHaveValue('Bug report');
    expect(within(dialog).getByRole('textbox', { name: 'Title' })).toHaveValue('Crash');
    expect(within(dialog).getByRole('textbox', { name: 'Description' })).toHaveValue('Steps');
    await user.clear(name);
    await user.type(name, 'Bug 2');
    await user.click(within(dialog).getByRole('button', { name: 'Save template' }));

    await waitFor(() => expect(mocks.api.updateTemplate).toHaveBeenCalledTimes(1));
    expect(mocks.api.updateTemplate).toHaveBeenCalledWith('w1', 'a', {
      name: 'Bug 2',
      fields: { title: 'Crash', description: 'Steps', priority: 2, dueInDays: 3 },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a refused save says why and keeps the dialog', async () => {
    mocks.api.updateTemplate.mockRejectedValue(new ApiError(403, 'forbidden', 'no'));
    const { user } = setup();
    await user.click(
      within(await screen.findByTestId('template-a')).getByRole('button', { name: 'Edit' }),
    );

    await user.click(screen.getByRole('button', { name: 'Save template' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Only owners and admins can change templates.',
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('Delete asks first, then removes the template and shows the list again', async () => {
    mocks.api.deleteTemplate.mockResolvedValue({ id: 'a' });
    const { user } = setup();
    const row = await screen.findByTestId('template-a');

    await user.click(within(row).getByRole('button', { name: 'Delete' }));
    expect(mocks.api.deleteTemplate).not.toHaveBeenCalled();
    const confirm = screen.getByRole('dialog', { name: 'Delete this template?' });
    expect(confirm).toHaveTextContent('“Bug report” will be removed for everyone in the team.');
    mocks.api.templates.mockResolvedValue({ templates: [template('b', 'Empty one')] });
    await user.click(within(confirm).getByRole('button', { name: 'Delete template' }));

    await waitFor(() => expect(mocks.api.deleteTemplate).toHaveBeenCalledWith('w1', 'a'));
    await waitFor(() => expect(screen.queryByTestId('template-a')).toBeNull());
    expect(screen.getByTestId('template-b')).toBeInTheDocument();
  });

  it('cancelling the question deletes nothing', async () => {
    const { user } = setup();
    await user.click(
      within(await screen.findByTestId('template-a')).getByRole('button', { name: 'Delete' }),
    );

    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(mocks.api.deleteTemplate).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('offline the last list stays, and changing a template says it needs a connection', async () => {
    const { user } = setup();
    const row = await screen.findByTestId('template-a');

    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    window.dispatchEvent(new Event('offline'));

    expect(await screen.findByText('Templates can only be changed online.')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(within(row).getByRole('button', { name: 'Delete' })).toBeDisabled();
    await user.click(within(row).getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says the list could not be loaded when a team has none to show and the read failed', async () => {
    mocks.api.templates.mockRejectedValue(new ApiError(0, 'network', 'offline'));

    setup();

    expect(
      (await screen.findAllByText('The templates could not be loaded.')).length,
    ).toBeGreaterThan(0);
  });
});
