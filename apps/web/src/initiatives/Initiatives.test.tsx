// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { MEMBERS } from '../issues/testing.ts';
import { makeProject, makeTeam } from '../planning/testing.ts';
import type { InitiativeDetailDto, InitiativeDto, ProjectDto } from '../planning/types.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';

vi.mock('../comments/useMembers.ts', () => ({
  useMembers: () => ({
    members: MEMBERS,
    byId: new Map(MEMBERS.map((member) => [member.id, member])),
    ready: true,
    nameOf: (id: string) => MEMBERS.find((member) => member.id === id)?.name ?? 'Somebody',
  }),
}));
const store = vi.hoisted(() => ({
  state: { projects: [] as unknown[], byId: new Map(), ready: true, failed: false },
}));
vi.mock('../planning/useProjects.ts', () => ({ useProjects: () => store.state }));
const api = vi.hoisted(() => ({
  fetchInitiatives: vi.fn(),
  fetchInitiative: vi.fn(),
  createInitiative: vi.fn(),
  updateInitiative: vi.fn(),
  setInitiativeProjects: vi.fn(),
  setInitiativeArchived: vi.fn(),
}));
vi.mock('../planning/initiatives-api.ts', () => api);
const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { InitiativesScreen } = await import('./InitiativesScreen.tsx');
const { InitiativeScreen } = await import('./InitiativeScreen.tsx');

const ENG = makeTeam('ENG');
const ID = '00000000-0000-4000-8000-0000000000aa';
const rollup = (count: number, avg = 0.5) => ({
  projectCount: count,
  statusCounts: { backlog: 0, planned: 0, started: count, paused: 0, completed: 0, canceled: 0 },
  averageProgress: avg,
});
const initiative = (extra: Partial<InitiativeDto> = {}): InitiativeDto => ({
  id: ID,
  name: 'Reliability',
  description: 'Fewer pages at night',
  ownerId: 'm2',
  targetDate: '2026-12-31',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  archivedAt: null,
  projectIds: [],
  rollup: rollup(0, 0),
  ...extra,
});
const detail = (
  projects: ProjectDto[],
  extra: Partial<InitiativeDetailDto> = {},
): InitiativeDetailDto => {
  const { projectIds: _ids, ...rest } = initiative({ rollup: rollup(projects.length) });
  return { ...rest, projects, ...extra };
};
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
  memberId = 'me',
  children,
}: {
  as?: 'owner' | 'admin' | 'member' | 'guest';
  memberId?: string;
  children: React.ReactNode;
}) {
  const shell: ShellState = {
    workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId, role },
    teams: [ENG],
    teamsReady: true,
    team: ENG,
  };
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <ShellContext.Provider value={shell}>{children}</ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>
  );
}

const A = makeProject(1, {
  name: 'Alpha',
  status: 'started',
  health: 'at_risk',
  teamIds: [ENG.id],
});
const B = makeProject(2, { name: 'Beta', status: 'planned', teamIds: [ENG.id] });
const C = makeProject(3, { name: 'Gamma', teamIds: [ENG.id], archivedAt: '2026-02-01T00:00:00Z' });

beforeEach(() => {
  window.history.replaceState({}, '', '/initiatives');
  for (const fn of Object.values(api)) fn.mockReset();
  nav.navigate.mockClear();
  projects([A, B, C]);
  api.fetchInitiatives.mockResolvedValue([
    initiative({ projectIds: [A.id], rollup: rollup(1, 0.25) }),
  ]);
  api.fetchInitiative.mockResolvedValue(detail([A]));
  api.setInitiativeProjects.mockResolvedValue(undefined);
  api.updateInitiative.mockResolvedValue(undefined);
  api.setInitiativeArchived.mockResolvedValue(undefined);
});
afterEach(() => cleanup());

describe('InitiativesScreen', () => {
  it('a guest is redirected home and nothing is asked of the server', async () => {
    render(
      <Screen as="guest">
        <InitiativesScreen />
      </Screen>,
    );
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/', { replace: true }));
    expect(api.fetchInitiatives).not.toHaveBeenCalled();
    expect(screen.queryByText('Reliability')).toBeNull();
  });

  it('lists name, owner, target date, project count and progress', async () => {
    render(
      <Screen>
        <InitiativesScreen />
      </Screen>,
    );
    expect(await screen.findByText('1 initiative')).toBeTruthy();
    const row = await screen.findByTestId(`initiative-row-${ID}`);
    expect(within(row).getByText('Reliability')).toBeTruthy();
    expect(within(row).getByLabelText('Bo Sample')).toBeTruthy();
    expect(within(row).getByText('1 project')).toBeTruthy();
    expect(within(row).getByText('25% done')).toBeTruthy();
    expect(within(row).getByText(/Target/)).toBeTruthy();
  });

  it('counts match the visible projects only', async () => {
    // The server counts what the person sees; the list never adds up what it was not given.
    api.fetchInitiatives.mockResolvedValue([
      initiative({ projectIds: [A.id, B.id], rollup: rollup(2) }),
    ]);
    render(
      <Screen>
        <InitiativesScreen />
      </Screen>,
    );
    expect(await screen.findByText('2 projects')).toBeTruthy();
    cleanup();
    api.fetchInitiative.mockResolvedValue(detail([A, B]));
    window.history.replaceState({}, '', `/initiatives/${ID}`);
    render(
      <Screen>
        <InitiativeScreen />
      </Screen>,
    );
    const list = await screen.findByRole('list', { name: 'Projects' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('2 projects')).toBeTruthy();
    // The status counts are the server's, over the same visible projects.
    const counts = screen.getByRole('list', { name: 'Projects by status' });
    expect(within(counts).getByText('In progress').closest('li')?.textContent).toContain('2');
  });

  it('only an owner or admin creates an initiative', async () => {
    const user = userEvent.setup();
    const first = render(
      <Screen>
        <InitiativesScreen />
      </Screen>,
    );
    await screen.findByText('Reliability');
    expect(screen.queryByRole('button', { name: 'New initiative' })).toBeNull();
    first.unmount();

    api.createInitiative.mockResolvedValue(initiative({ id: 'new' }));
    render(
      <Screen as="admin">
        <InitiativesScreen />
      </Screen>,
    );
    await user.click(await screen.findByRole('button', { name: 'New initiative' }));
    const dialog = screen.getByRole('dialog', { name: 'New initiative' });
    await user.click(within(dialog).getByRole('button', { name: 'Create initiative' }));
    expect(within(dialog).getByText('Give the initiative a name.')).toBeTruthy();
    await user.type(within(dialog).getByLabelText('Name'), 'Growth');
    await user.click(within(dialog).getByRole('button', { name: 'Create initiative' }));
    await waitFor(() => expect(api.createInitiative).toHaveBeenCalledWith('w', { name: 'Growth' }));
    expect(nav.navigate).toHaveBeenCalledWith('/initiatives/new');
  });
});

describe('InitiativeScreen', () => {
  beforeEach(() => window.history.replaceState({}, '', `/initiatives/${ID}`));

  it('a guest is redirected home', async () => {
    render(
      <Screen as="guest">
        <InitiativeScreen />
      </Screen>,
    );
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/', { replace: true }));
    expect(api.fetchInitiative).not.toHaveBeenCalled();
  });

  it('shows the description and the visible projects with status and health', async () => {
    render(
      <Screen>
        <InitiativeScreen />
      </Screen>,
    );
    expect(await screen.findByText('Fewer pages at night')).toBeTruthy();
    const row = screen.getByTestId(`initiative-project-${A.id}`);
    expect(within(row).getByText('Alpha')).toBeTruthy();
    expect(within(row).getByText('In progress')).toBeTruthy();
    expect(within(row).getByRole('img', { name: 'At risk' })).toBeTruthy();
  });

  it('a member sees the screens read-only unless they own the initiative', async () => {
    const first = render(
      <Screen>
        <InitiativeScreen />
      </Screen>,
    );
    await screen.findByText('Alpha');
    expect(screen.queryByRole('button', { name: 'Add a project' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Alpha' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit initiative' })).toBeNull();
    expect(screen.getByText('You can read this initiative but not change it.')).toBeTruthy();
    first.unmount();

    // m2 owns the initiative: a member who is its owner may fill it.
    render(
      <Screen memberId="m2">
        <InitiativeScreen />
      </Screen>,
    );
    await screen.findByText('Alpha');
    expect(screen.getByRole('button', { name: 'Add a project' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove Alpha' })).toBeTruthy();
  });

  it("adding a project uses the store's visible list: not archived, not already in", async () => {
    const user = userEvent.setup();
    api.fetchInitiative.mockResolvedValue(detail([A]));
    render(
      <Screen as="admin">
        <InitiativeScreen />
      </Screen>,
    );
    await user.click(await screen.findByRole('button', { name: 'Add a project' }));
    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Beta']);
    await user.click(screen.getByRole('option', { name: 'Beta' }));
    await waitFor(() =>
      expect(api.setInitiativeProjects).toHaveBeenCalledWith('w', ID, [A.id, B.id]),
    );
  });

  it('removing a project sends the list without it', async () => {
    const user = userEvent.setup();
    api.fetchInitiative.mockResolvedValue(detail([A, B]));
    render(
      <Screen as="owner">
        <InitiativeScreen />
      </Screen>,
    );
    await user.click(await screen.findByRole('button', { name: 'Remove Alpha' }));
    await waitFor(() => expect(api.setInitiativeProjects).toHaveBeenCalledWith('w', ID, [B.id]));
  });

  it('an archived initiative is read-only with a banner, and may be unarchived', async () => {
    const user = userEvent.setup();
    api.fetchInitiative.mockResolvedValue(detail([A], { archivedAt: '2026-02-01T00:00:00Z' }));
    render(
      <Screen as="admin">
        <InitiativeScreen />
      </Screen>,
    );
    expect(
      await screen.findByText(
        'This initiative is archived. It is read-only until it is unarchived.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add a project' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Alpha' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Unarchive initiative' }));
    await waitFor(() => expect(api.setInitiativeArchived).toHaveBeenCalledWith('w', ID, false));
  });

  it('edits only what changed', async () => {
    const user = userEvent.setup();
    render(
      <Screen as="admin">
        <InitiativeScreen />
      </Screen>,
    );
    await user.click(await screen.findByRole('button', { name: 'Edit initiative' }));
    const name = screen.getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Reliability 2');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.updateInitiative).toHaveBeenCalledWith('w', ID, { name: 'Reliability 2' }),
    );
  });

  it('says so when the server does not know the initiative', async () => {
    const { ApiError } = await import('../api.ts');
    api.fetchInitiative.mockRejectedValue(new ApiError(404, 'not_found', 'x'));
    render(
      <Screen>
        <InitiativeScreen />
      </Screen>,
    );
    expect(await screen.findByText('This initiative is not available.')).toBeTruthy();
  });
});
