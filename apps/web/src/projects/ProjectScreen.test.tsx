// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { MEMBERS } from '../issues/testing.ts';
import { makeProject, makeTeam } from '../planning/testing.ts';
import type { MilestoneDto, ProjectDto, ProjectUpdateDto } from '../planning/types.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';

vi.mock('../comments/useMembers.ts', () => ({
  useMembers: () => ({
    members: MEMBERS,
    byId: new Map(MEMBERS.map((member) => [member.id, member])),
    ready: true,
    nameOf: (id: string) => MEMBERS.find((member) => member.id === id)?.name ?? 'Somebody',
  }),
}));
// The editor reads search and mention data; here a textarea stands in for it.
vi.mock('../editor/MarkdownEditor.tsx', () => ({
  MarkdownEditor: (props: { value: string; onChange: (next: string) => void; label: string }) => (
    <textarea
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
    />
  ),
}));
vi.mock('./ProjectIssues.tsx', () => ({ ProjectIssues: () => <p>project issues</p> }));
vi.mock('../documents/DocumentScreen.tsx', () => ({
  DocumentScreen: ({ documentId, onBack }: { documentId: string; onBack: () => void }) => (
    <button type="button" onClick={onBack}>
      document {documentId}
    </button>
  ),
}));

type Doc = {
  id: string;
  teamId: string;
  title: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
};
const server = vi.hoisted(() => ({
  project: null as unknown as ProjectDto,
  milestones: [] as MilestoneDto[],
  updates: [] as ProjectUpdateDto[],
  documents: [] as Doc[],
  fail: null as unknown,
}));

const healthOfNewest = () => server.updates.find((u) => u.deletedAt === null)?.health ?? null;
const api = vi.hoisted(() => ({
  fetchProject: vi.fn(),
  fetchMilestones: vi.fn(),
  fetchUpdates: vi.fn(),
  fetchProjectDocuments: vi.fn(),
  updateProject: vi.fn(),
  setProjectArchived: vi.fn(),
  createMilestone: vi.fn(),
  updateMilestone: vi.fn(),
  deleteMilestone: vi.fn(),
  orderMilestones: vi.fn(),
  postUpdate: vi.fn(),
  editUpdate: vi.fn(),
  deleteUpdate: vi.fn(),
  createProjectDocument: vi.fn(),
}));
vi.mock('../planning/projects-api.ts', () => api);

const { ProjectScreen } = await import('./ProjectScreen.tsx');

const ENG = makeTeam('ENG');
const OPS = makeTeam('OPS');
const HIDDEN = makeTeam('SEC', { private: true });

const milestone = (n: number, name: string): MilestoneDto => ({
  id: `m${n}`,
  projectId: 'p',
  name,
  description: '',
  targetDate: null,
  sortOrder: n,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  issues: n,
  done: 0,
});
const update = (
  n: number,
  health: ProjectUpdateDto['health'],
  body: string,
  extra: Partial<ProjectUpdateDto> = {},
): ProjectUpdateDto => ({
  id: `u${n}`,
  projectId: 'p',
  authorId: 'me',
  health,
  body,
  createdAt: `2026-02-0${n}T10:00:00Z`,
  editedAt: null,
  deletedAt: null,
  ...extra,
});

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
          <ProjectScreen />
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>
  );
}

const ID = '00000000-0000-4000-8000-000000000001';
const open = (tab = '') => window.history.replaceState({}, '', `/projects/${ID}${tab}`);

beforeEach(() => {
  open();
  server.project = makeProject(1, {
    name: 'Apollo',
    teamIds: [ENG.id, OPS.id],
    health: 'on_track',
    summary: 'Land it',
  });
  server.milestones = [milestone(1, 'Alpha'), milestone(2, 'Beta'), milestone(3, 'Gamma')];
  server.updates = [update(1, 'on_track', 'All good')];
  server.documents = [];
  server.fail = null;
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchProject.mockImplementation(async () => {
    if (server.fail) throw server.fail;
    return { ...server.project, content: 'The plan' };
  });
  api.fetchMilestones.mockImplementation(async () => structuredClone(server.milestones));
  api.fetchUpdates.mockImplementation(async () => structuredClone(server.updates));
  api.fetchProjectDocuments.mockImplementation(async () => structuredClone(server.documents));
  api.postUpdate.mockImplementation(
    async (_w: string, _p: string, input: { health: ProjectUpdateDto['health']; body: string }) => {
      server.updates.unshift(
        update(server.updates.length + 1, input.health, input.body, {
          createdAt: '2026-03-01T10:00:00Z',
        }),
      );
      server.project = { ...server.project, health: healthOfNewest() };
    },
  );
  api.deleteUpdate.mockImplementation(async (_w: string, id: string) => {
    server.updates = server.updates.map((u) =>
      u.id === id ? { ...u, body: '', deletedAt: '2026-03-02T00:00:00Z' } : u,
    );
    server.project = { ...server.project, health: healthOfNewest() };
  });
  api.orderMilestones.mockImplementation(async (_w: string, _p: string, ids: string[]) => {
    server.milestones = ids.map((id, index) => ({
      ...(server.milestones.find((m) => m.id === id) as MilestoneDto),
      sortOrder: index + 1,
    }));
  });
  api.updateProject.mockResolvedValue(undefined);
  api.setProjectArchived.mockResolvedValue(undefined);
  api.createMilestone.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
});

const header = () => screen.getByTestId('project-header');

describe('ProjectScreen', () => {
  it('shows the project, its teams and its milestones', async () => {
    render(<Screen />);
    expect(await screen.findByRole('heading', { name: 'Apollo' })).toBeTruthy();
    expect(within(header()).getByText('On track')).toBeTruthy();
    expect(await screen.findByText('The plan')).toBeTruthy();
    expect(await screen.findByText('Alpha')).toBeTruthy();
  });

  it('posting an update with health at_risk shows it first and sets the header health', async () => {
    open('?tab=updates');
    const user = userEvent.setup();
    render(<Screen />);
    await screen.findByText('All good');
    await user.selectOptions(screen.getByLabelText('Health'), 'at_risk');
    await user.type(screen.getByLabelText('What changed?'), 'Slipping a week');
    await user.click(screen.getByRole('button', { name: 'Post update' }));

    await waitFor(() => expect(within(header()).getByText('At risk')).toBeTruthy());
    const feed = screen.getAllByTestId(/^update-/);
    expect(within(feed[0] as HTMLElement).getByText('Slipping a week')).toBeTruthy();
    expect(within(feed[0] as HTMLElement).getByText('At risk')).toBeTruthy();
    expect(api.postUpdate).toHaveBeenCalledWith('w', ID, {
      health: 'at_risk',
      body: 'Slipping a week',
    });
  });

  it('deleting the newest update falls back to the previous health', async () => {
    open('?tab=updates');
    server.updates = [
      update(2, 'off_track', 'Bad week', { createdAt: '2026-02-09T10:00:00Z' }),
      update(1, 'on_track', 'All good'),
    ];
    server.project = { ...server.project, health: 'off_track' };
    const user = userEvent.setup();
    render(<Screen />);
    await screen.findByText('Bad week');
    expect(within(header()).getByText('Off track')).toBeTruthy();

    await user.click(screen.getAllByRole('button', { name: 'Delete update' })[0] as HTMLElement);
    await waitFor(() => expect(within(header()).getByText('On track')).toBeTruthy());
    expect(screen.getByText('This update was deleted.')).toBeTruthy();
    expect(screen.queryByText('Bad week')).toBeNull();
  });

  it('milestone reorder by keyboard (Alt+Up/Down) sends the order', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    const down = await screen.findByRole('button', { name: 'Move Beta down' });
    down.focus();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await waitFor(() =>
      expect(api.orderMilestones).toHaveBeenCalledWith('w', ID, ['m2', 'm1', 'm3']),
    );
    // The focus stays on the milestone that moved, and the move is announced.
    await waitFor(() =>
      expect(document.activeElement?.closest('li')?.getAttribute('data-testid')).toBe(
        'milestone-m2',
      ),
    );
    expect(screen.getByRole('status').textContent).toContain('Beta is now number 1 of 3');

    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await waitFor(() =>
      expect(api.orderMilestones).toHaveBeenLastCalledWith('w', ID, ['m1', 'm2', 'm3']),
    );
  });

  it('the first milestone cannot move up and the last cannot move down', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    const up = (await screen.findByRole('button', { name: 'Move Alpha up' })) as HTMLButtonElement;
    expect(up.disabled).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Move Gamma down' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    up.focus();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(api.orderMilestones).not.toHaveBeenCalled();
  });

  it('adds a milestone with the keyboard alone', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await screen.findByText('Alpha');
    await user.type(screen.getByLabelText('Milestone name'), 'Beta two{Enter}');
    await waitFor(() =>
      expect(api.createMilestone).toHaveBeenCalledWith('w', ID, { name: 'Beta two' }),
    );
  });

  it('deleting a milestone asks first', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(await screen.findByRole('button', { name: 'Delete Beta' }));
    expect(api.deleteMilestone).not.toHaveBeenCalled();
    expect(
      screen.getByText('Delete the milestone Beta? Its issues stay in the project.'),
    ).toBeTruthy();
    api.deleteMilestone.mockResolvedValue(undefined);
    await user.click(screen.getByRole('button', { name: 'Delete milestone' }));
    await waitFor(() => expect(api.deleteMilestone).toHaveBeenCalledWith('w', 'm2'));
  });

  it('edits the project fields and saves only what changed', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(await screen.findByRole('button', { name: 'Edit project' }));
    const name = screen.getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Apollo 2');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('w', ID, { name: 'Apollo 2' }),
    );
  });

  it('a guest sees everything read-only', async () => {
    server.project = { ...server.project, canEdit: true }; // whatever the server says, a guest never edits
    server.updates = [update(1, 'on_track', 'All good', { authorId: 'm2' })];
    open('?tab=updates');
    const { unmount } = render(<Screen as="guest" teams={[ENG]} />);
    await screen.findByText('All good');
    expect(screen.queryByRole('button', { name: 'Post update' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete update' })).toBeNull();
    expect(screen.getByText('You can read this project but not change it.')).toBeTruthy();
    unmount();

    open();
    render(<Screen as="guest" teams={[ENG]} />);
    await screen.findByText('Alpha');
    expect(screen.queryByRole('button', { name: 'Edit project' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive project' })).toBeNull();
    expect(screen.queryByLabelText('Milestone name')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete / })).toBeNull();
  });

  it('a person who does not see every team of the project reads it without edit controls', async () => {
    server.project = { ...server.project, canEdit: false, teamIds: [ENG.id] };
    render(<Screen teams={[ENG]} />);
    await screen.findByText('Alpha');
    expect(screen.queryByRole('button', { name: 'Edit project' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive project' })).toBeNull();
    expect(screen.queryByLabelText('Milestone name')).toBeNull();
    expect(screen.getByText('You can read this project but not change it.')).toBeTruthy();
  });

  it('an archived project is read-only with a banner', async () => {
    server.project = { ...server.project, archivedAt: '2026-02-01T00:00:00Z' };
    render(<Screen />);
    expect(
      await screen.findByText('This project is archived. It is read-only until it is unarchived.'),
    ).toBeTruthy();
    await screen.findByText('Alpha');
    expect(screen.queryByRole('button', { name: 'Edit project' })).toBeNull();
    expect(screen.queryByLabelText('Milestone name')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
    expect(screen.getByRole('button', { name: 'Unarchive project' })).toBeTruthy();
    cleanup();
    open('?tab=updates');
    render(<Screen />);
    await screen.findByText('All good');
    expect(screen.queryByRole('button', { name: 'Post update' })).toBeNull();
  });

  it('a document of a team the person does not see is not listed', async () => {
    open('?tab=documents');
    const doc = (id: string, teamId: string, title: string): Doc => ({
      id,
      teamId,
      title,
      createdBy: 'me',
      updatedBy: 'me',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      archivedAt: null,
    });
    server.documents = [doc('d1', ENG.id, 'Runbook'), doc('d2', HIDDEN.id, 'Secret plan')];
    render(<Screen teams={[ENG, OPS]} />);
    expect(await screen.findByText('Runbook')).toBeTruthy();
    expect(screen.queryByText('Secret plan')).toBeNull();
  });

  it('a new document asks which of the project teams the person sees', async () => {
    open('?tab=documents');
    server.project = { ...server.project, teamIds: [ENG.id, OPS.id, HIDDEN.id] };
    api.createProjectDocument.mockResolvedValue('d9');
    const user = userEvent.setup();
    render(<Screen teams={[ENG, OPS]} />);
    const team = (await screen.findByLabelText('Team of the new document')) as HTMLSelectElement;
    expect([...team.options].map((option) => option.textContent)).toEqual(['ENG', 'OPS']);
    await user.selectOptions(team, OPS.id);
    await user.click(screen.getByRole('button', { name: 'New document' }));
    await waitFor(() => expect(api.createProjectDocument).toHaveBeenCalledTimes(1));
    expect(api.createProjectDocument.mock.calls[0]?.slice(0, 2)).toEqual(['w', OPS.id]);
    expect(api.createProjectDocument.mock.calls[0]?.[2]).toMatchObject({ projectId: ID });
    // The new document opens in place; Back returns to the list.
    await user.click(await screen.findByRole('button', { name: 'document d9' }));
    expect(await screen.findByRole('button', { name: 'New document' })).toBeTruthy();
  });

  it('says the project is not available when the server answers 404', async () => {
    server.fail = new ApiError(404, 'not_found', 'x');
    render(<Screen />);
    expect(await screen.findByText('This project is not available.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Apollo' })).toBeNull();
  });

  it('tabs move with the arrow keys and live in the address', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await screen.findByText('Alpha');
    const overview = screen.getByRole('tab', { name: 'Overview' });
    overview.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Updates' }).getAttribute('aria-selected')).toBe('true');
    expect(window.location.search).toBe('?tab=updates');
  });
});
