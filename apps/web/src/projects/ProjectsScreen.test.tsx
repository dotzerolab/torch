// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { MEMBERS } from '../issues/testing.ts';
import { makeProject, makeTeam } from '../planning/testing.ts';
import type { ProjectDto } from '../planning/types.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';

const shapesAsked: { kind: string }[] = [];
vi.mock('../sync/shapes.ts', () => ({
  useShape: (key: { kind: string }) => {
    shapesAsked.push(key);
    return { id: 'collection' };
  },
}));

const members = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../comments/useMembers.ts', () => ({
  useMembers: () => ({
    members: members.list,
    nameOf: (id: string) => id,
    byId: new Map((members.list as { id: string }[]).map((member) => [member.id, member])),
    ready: true,
  }),
}));

const store = vi.hoisted(() => ({
  state: { projects: [] as unknown[], byId: new Map(), ready: true, failed: false },
}));
vi.mock('../planning/useProjects.ts', () => ({ useProjects: () => store.state }));

const api = vi.hoisted(() => ({ createProject: vi.fn() }));
vi.mock('../planning/projects-api.ts', () => api);

const { ProjectsScreen } = await import('./ProjectsScreen.tsx');

const ENG = makeTeam('ENG');
const OPS = makeTeam('OPS');

const projects = (list: ProjectDto[]) => {
  store.state = {
    projects: list,
    byId: new Map(list.map((p) => [p.id, p])),
    ready: true,
    failed: false,
  };
};

function Screen({
  as: role = 'member',
  teams = [ENG, OPS],
}: {
  as?: 'owner' | 'admin' | 'member' | 'guest';
  teams?: ReturnType<typeof makeTeam>[];
}) {
  const shell: ShellState = {
    workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
    teams,
    teamsReady: true,
    team: teams[0] ?? null,
  };
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <ShellContext.Provider value={shell}>
          <ProjectsScreen />
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>
  );
}

const names = () => screen.queryAllByTestId(/^project-name-/).map((el) => el.textContent);

beforeEach(() => {
  window.history.replaceState({}, '', '/projects');
  members.list = MEMBERS;
  shapesAsked.length = 0;
  api.createProject.mockReset();
  api.createProject.mockResolvedValue({ id: 'new' });
  projects([
    makeProject(1, { name: 'Alpha', status: 'started', leadId: 'me', teamIds: [ENG.id] }),
    makeProject(2, { name: 'Beta', status: 'planned', leadId: 'm2', teamIds: [OPS.id] }),
    makeProject(3, {
      name: 'Gamma alpha',
      status: 'started',
      leadId: null,
      teamIds: [ENG.id, OPS.id],
    }),
    makeProject(4, { name: 'Old', status: 'completed', archivedAt: '2026-02-01T00:00:00Z' }),
  ]);
});
afterEach(() => {
  cleanup();
});

describe('ProjectsScreen', () => {
  it('lists the projects that are not archived, with status, lead and teams', () => {
    render(<Screen />);
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma alpha']);
    const row = screen.getByTestId('project-row-00000000-0000-4000-8000-000000000001');
    expect(within(row).getByText('In progress')).toBeTruthy();
    expect(within(row).getByText('ENG')).toBeTruthy();
    expect(within(row).getByLabelText('Ada Tester')).toBeTruthy();
  });

  it('filters round-trip through the URL', async () => {
    window.history.replaceState({}, '', '/projects?status=started&team=ENG&lead=me&q=alp');
    const user = userEvent.setup();
    render(<Screen />);

    // The address is read into the controls and the list.
    expect(names()).toEqual(['Alpha']);
    expect((screen.getByLabelText('Status') as HTMLSelectElement).value).toBe('started');
    expect((screen.getByLabelText('Team') as HTMLSelectElement).value).toBe('ENG');
    expect((screen.getByLabelText('Lead') as HTMLSelectElement).value).toBe('me');
    expect((screen.getByLabelText('Filter by name') as HTMLInputElement).value).toBe('alp');

    // A control writes the address back, without a history entry per keystroke.
    await user.selectOptions(screen.getByLabelText('Status'), 'planned');
    expect(new URLSearchParams(window.location.search).get('status')).toBe('planned');
    expect(new URLSearchParams(window.location.search).get('team')).toBe('ENG');
    await user.clear(screen.getByLabelText('Filter by name'));
    await user.type(screen.getByLabelText('Filter by name'), 'be');
    expect(new URLSearchParams(window.location.search).get('q')).toBe('be');
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(window.location.search).toBe('');
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma alpha']);
  });

  it('shows archived projects only when asked, and says so in the address', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(screen.getByLabelText('Show archived'));
    expect(names()).toContain('Old');
    expect(window.location.search).toBe('?archived=1');
  });

  it('a guest sees projects of own teams, no create button', async () => {
    const user = userEvent.setup();
    render(<Screen as="guest" teams={[ENG]} />);
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma alpha']);
    expect(screen.queryByRole('button', { name: 'New project' })).toBeNull();
    await user.keyboard('c');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a project whose teams the person cannot all see shows only the visible team chips', () => {
    projects([makeProject(1, { name: 'Mixed', teamIds: [ENG.id, 'hidden-team'] })]);
    render(<Screen teams={[ENG]} />);
    const row = screen.getByTestId('project-row-00000000-0000-4000-8000-000000000001');
    expect(within(row).getByText('ENG')).toBeTruthy();
    expect(within(row).queryByText('hidden-team')).toBeNull();
    expect(row.textContent).not.toContain('hidden');
  });

  it('a project with no visible team chip still draws, without chips', () => {
    projects([makeProject(1, { name: 'Alone', teamIds: [] })]);
    render(<Screen teams={[ENG]} />);
    expect(names()).toEqual(['Alone']);
  });

  it('c opens the create dialog; Escape closes it', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.keyboard('c');
    expect(screen.getByRole('dialog', { name: 'New project' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('create validates dates', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dialog = screen.getByRole('dialog', { name: 'New project' });
    await user.type(within(dialog).getByLabelText('Name'), 'Launch');
    await user.click(within(dialog).getByLabelText('Team ENG'));
    await user.type(within(dialog).getByLabelText('Start date'), '2026-05-10');
    await user.type(within(dialog).getByLabelText('Target date'), '2026-05-01');
    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    expect(within(dialog).getByText('The target date is before the start date.')).toBeTruthy();
    expect(api.createProject).not.toHaveBeenCalled();

    await user.clear(within(dialog).getByLabelText('Target date'));
    await user.type(within(dialog).getByLabelText('Target date'), '2026-06-01');
    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(api.createProject).toHaveBeenCalledTimes(1));
    expect(api.createProject.mock.calls[0]?.[1]).toMatchObject({
      name: 'Launch',
      teamIds: [ENG.id],
      startDate: '2026-05-10',
      targetDate: '2026-06-01',
    });
  });

  it('a project needs a name and a team', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dialog = screen.getByRole('dialog', { name: 'New project' });
    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    expect(within(dialog).getByText('Give the project a name.')).toBeTruthy();
    expect(
      within(dialog).getByText('Choose at least one team.', { selector: 'p[role="alert"]' }),
    ).toBeTruthy();
    expect(api.createProject).not.toHaveBeenCalled();
  });

  it('offers only the teams the person sees and only people who can lead', async () => {
    members.list = [...MEMBERS, { ...MEMBERS[0], id: 'g1', name: 'Gus Guest', role: 'guest' }];
    const user = userEvent.setup();
    render(<Screen teams={[ENG]} />);
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dialog = screen.getByRole('dialog', { name: 'New project' });
    expect(
      within(dialog)
        .getAllByRole('checkbox')
        .map((box) => (box as HTMLInputElement).value),
    ).toEqual([ENG.id]);
    const lead = within(dialog).getByLabelText('Lead') as HTMLSelectElement;
    const offered = [...lead.options].map((option) => option.textContent);
    expect(offered).toContain('Ada Tester');
    expect(offered).not.toContain('Gus Guest');
    expect(offered).not.toContain('Cy Gone');
  });

  it('a refusal stays in the dialog with its message', async () => {
    api.createProject.mockRejectedValue(new ApiError(422, 'invalid_reference', 'x'));
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dialog = screen.getByRole('dialog', { name: 'New project' });
    await user.type(within(dialog).getByLabelText('Name'), 'Launch');
    await user.click(within(dialog).getByLabelText('Team ENG'));
    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    expect(
      await within(dialog).findByText('The lead or a member cannot work on this project.'),
    ).toBeTruthy();
  });

  it('no live shape added', () => {
    render(<Screen />);
    expect(shapesAsked).toEqual([]);
  });

  it('says the list is old when the last read failed', () => {
    store.state = { ...store.state, failed: true };
    render(<Screen />);
    expect(
      screen.getByText('The projects could not be refreshed. Showing the last list.'),
    ).toBeTruthy();
  });

  it('draws an empty state, a different one when filters hide everything', async () => {
    projects([]);
    const { unmount } = render(<Screen />);
    expect(screen.getByText('No projects yet')).toBeTruthy();
    unmount();
    projects([makeProject(1, { name: 'Alpha' })]);
    window.history.replaceState({}, '', '/projects?q=zzz');
    render(<Screen />);
    expect(screen.getByText('No project matches these filters.')).toBeTruthy();
  });
});
