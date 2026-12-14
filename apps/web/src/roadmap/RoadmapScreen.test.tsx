// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { MEMBERS } from '../issues/testing.ts';
import { makeProject, makeTeam } from '../planning/testing.ts';
import type { InitiativeDto, ProjectDto } from '../planning/types.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import { ROW_H } from './useRoadmapState.ts';

const shapesAsked: { kind: string }[] = [];
vi.mock('../sync/shapes.ts', () => ({
  useShape: (key: { kind: string }) => {
    shapesAsked.push(key);
    return { id: 'collection' };
  },
}));

vi.mock('../comments/useMembers.ts', () => ({
  useMembers: () => ({
    members: MEMBERS,
    nameOf: (id: string) => id,
    byId: new Map(MEMBERS.map((member) => [member.id, member])),
    ready: true,
  }),
}));

const store = vi.hoisted(() => ({
  state: { projects: [] as unknown[], byId: new Map(), ready: true, failed: false },
}));
vi.mock('../planning/useProjects.ts', () => ({ useProjects: () => store.state }));

const api = vi.hoisted(() => ({
  fetchMilestones: vi.fn(),
  fetchInitiatives: vi.fn(),
}));
vi.mock('../planning/projects-api.ts', () => ({ fetchMilestones: api.fetchMilestones }));
vi.mock('../planning/initiatives-api.ts', () => ({ fetchInitiatives: api.fetchInitiatives }));

const { RoadmapScreen } = await import('./RoadmapScreen.tsx');

const ENG = makeTeam('ENG');
const OPS = makeTeam('OPS');

const setProjects = (list: ProjectDto[]) => {
  store.state = {
    projects: list,
    byId: new Map(list.map((p) => [p.id, p])),
    ready: true,
    failed: false,
  };
};

const day = (offset: number) => {
  const d = new Date(Date.UTC(2027, 0, 1) + offset * 86_400_000);
  return d.toISOString().slice(0, 10);
};

const many = (count: number): ProjectDto[] =>
  Array.from({ length: count }, (_, i) =>
    makeProject(i + 1, {
      name: `Project ${String(i + 1).padStart(3, '0')}`,
      startDate: i % 10 === 0 ? null : day(i % 300),
      targetDate: i % 10 === 0 ? null : day((i % 300) + 20 + (i % 40)),
      teamIds: i % 5 === 0 ? [ENG.id, OPS.id] : [ENG.id],
    }),
  );

function Screen({ as: role = 'member' }: { as?: 'owner' | 'admin' | 'member' | 'guest' }) {
  const shell: ShellState = {
    workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role },
    teams: [ENG, OPS],
    teamsReady: true,
    team: ENG,
  };
  return (
    <LocaleProvider locale="en">
      <ShellContext.Provider value={shell}>
        <RoadmapScreen />
      </ShellContext.Provider>
    </LocaleProvider>
  );
}

const rows = () => screen.queryAllByRole('row');
const projectRowNames = () =>
  screen
    .queryAllByTestId(/^roadmap-name-/)
    .map((el) => el.textContent?.trim())
    .filter(Boolean);

beforeEach(() => {
  window.history.replaceState({}, '', '/roadmap');
  document.documentElement.removeAttribute('data-theme');
  shapesAsked.length = 0;
  api.fetchMilestones.mockReset();
  api.fetchMilestones.mockResolvedValue([]);
  api.fetchInitiatives.mockReset();
  api.fetchInitiatives.mockResolvedValue([]);
  setProjects([]);
});
afterEach(cleanup);

describe('RoadmapScreen', () => {
  it('rows outside the window are not in the DOM (500 projects → under 60 rows)', async () => {
    setProjects(many(500));
    render(<Screen />);
    const grid = await screen.findByRole('grid', { name: 'Roadmap timeline' });
    const shown = rows().length;
    // One header row plus the window; the whole list is 500.
    expect(shown).toBeGreaterThan(10);
    expect(shown).toBeLessThan(60);
    expect(grid.getAttribute('aria-rowcount')).toBe('501');
    expect(screen.queryByText('Project 500')).toBeNull();
  });

  it('draws the windowed rows after a scroll and drops the ones left behind', async () => {
    setProjects(many(500));
    render(<Screen />);
    const grid = await screen.findByRole('grid', { name: 'Roadmap timeline' });
    const indexes = () => rows().map((row) => Number(row.getAttribute('aria-rowindex')));
    expect(Math.max(...indexes())).toBeLessThan(40);
    act(() => {
      grid.scrollTop = ROW_H * 300;
      grid.dispatchEvent(new Event('scroll'));
    });
    await waitFor(() => expect(Math.max(...indexes())).toBeGreaterThan(300));
    // The header row (1) is always there; the body rows are the ones near 300.
    const body = indexes().filter((index) => index > 1);
    expect(Math.min(...body)).toBeGreaterThan(280);
    expect(rows().length).toBeLessThan(60);
  });

  it('a bar has an accessible name: name, status, from, to, health', async () => {
    setProjects([
      makeProject(1, {
        name: 'Alpha',
        status: 'started',
        health: 'at_risk',
        startDate: '2027-03-01',
        targetDate: '2027-04-15',
      }),
      makeProject(2, { name: 'Beta' }),
    ]);
    render(<Screen />);
    const bar = await screen.findByRole('link', {
      name: 'Alpha, In progress, from Mar 1, 2027 to Apr 15, 2027, At risk',
    });
    expect(bar.getAttribute('href')).toBe(`/projects/${makeProject(1).id}`);
    // No dates: a dot that says so, still named.
    expect(
      screen.getByRole('link', { name: 'Beta, In progress, not scheduled, No update yet' }),
    ).toBeTruthy();
  });

  it('keyboard moves and opens', async () => {
    setProjects(many(30));
    const user = userEvent.setup();
    render(<Screen />);
    const grid = await screen.findByRole('grid', { name: 'Roadmap timeline' });
    const first = projectRowNames()[0];
    await user.keyboard('j');
    const active = () => rows().filter((row) => row.getAttribute('data-active') === 'true');
    const nameOfActive = () =>
      within(active()[0] as HTMLElement).getByTestId(/^roadmap-name-/).textContent;
    expect(active()).toHaveLength(1);
    expect(nameOfActive()).toBe(first);
    expect(grid.getAttribute('aria-activedescendant')).toBe(active()[0]?.id);
    await user.keyboard('j');
    const second = projectRowNames()[1];
    expect(nameOfActive()).toBe(second);
    await user.keyboard('k');
    expect(nameOfActive()).toBe(first);
    await user.keyboard('{ArrowDown}');
    expect(nameOfActive()).toBe(second);
    // Enter on the grid opens the project of the active row.
    const id = active()[0]?.getAttribute('data-project');
    await user.keyboard('{Enter}');
    expect(window.location.pathname).toBe(`/projects/${id}`);
  });

  it('+ and - change the zoom, t and shift+g act, and / focuses the name filter', async () => {
    setProjects(many(20));
    const user = userEvent.setup();
    render(<Screen />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    const pressed = () =>
      screen
        .getAllByRole('button', { pressed: true })
        .map((button) => button.textContent)
        .join(',');
    expect(pressed()).toBe('Months');
    await user.keyboard('+');
    expect(pressed()).toBe('Weeks');
    expect(window.location.search).toContain('scale=week');
    await user.keyboard('-');
    await user.keyboard('-');
    expect(pressed()).toBe('Quarters');
    await user.keyboard('{Shift>}G{/Shift}');
    expect(window.location.search).toContain('group=team');
    await user.keyboard('/');
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Filter by name' }));
  });

  it('URL carries scale, group, filters', async () => {
    setProjects(many(40));
    const user = userEvent.setup();
    const { unmount } = render(<Screen />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    await user.click(screen.getByRole('button', { name: 'Weeks' }));
    await user.selectOptions(screen.getByLabelText('Group by'), 'team');
    await user.selectOptions(screen.getByLabelText('Team'), 'OPS');
    await user.type(screen.getByRole('searchbox', { name: 'Filter by name' }), '01');
    const params = new URLSearchParams(window.location.search);
    expect(Object.fromEntries(params)).toEqual({
      scale: 'week',
      group: 'team',
      team: 'OPS',
      q: '01',
    });
    // The same address gives the same screen, and the defaults leave the address clean.
    unmount();
    render(<Screen />);
    expect(
      (await screen.findByRole('button', { name: 'Weeks' })).getAttribute('aria-pressed'),
    ).toBe('true');
    expect((screen.getByLabelText('Group by') as HTMLSelectElement).value).toBe('team');
    expect((screen.getByLabelText('Team') as HTMLSelectElement).value).toBe('OPS');
    expect(
      (screen.getByRole('searchbox', { name: 'Filter by name' }) as HTMLInputElement).value,
    ).toBe('01');
    await user.click(screen.getByRole('button', { name: 'Months' }));
    await user.selectOptions(screen.getByLabelText('Group by'), 'none');
    expect(new URLSearchParams(window.location.search).has('scale')).toBe(false);
    expect(new URLSearchParams(window.location.search).has('group')).toBe(false);
  });

  it('grouping by team lists a two-team project under both', async () => {
    setProjects([
      makeProject(1, {
        name: 'Alpha',
        teamIds: [ENG.id, OPS.id],
        startDate: day(10),
        targetDate: day(40),
      }),
      makeProject(2, { name: 'Beta', teamIds: [OPS.id] }),
    ]);
    window.history.replaceState({}, '', '/roadmap?group=team');
    render(<Screen />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    const names = screen
      .getAllByRole('row')
      .map((row) => row.textContent?.replace(/\s+/g, ' ').trim());
    expect(names.filter((n) => n?.includes('Alpha'))).toHaveLength(2);
    expect(names.some((n) => n?.startsWith('ENG'))).toBe(true);
    expect(names.some((n) => n?.startsWith('OPS'))).toBe(true);
  });

  it('shows only the projects the list holds, and a guest is not asked for initiatives', async () => {
    setProjects([makeProject(1, { name: 'In my team', teamIds: [ENG.id] })]);
    render(<Screen as="guest" />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    expect(projectRowNames()).toEqual(['In my team']);
    expect(api.fetchInitiatives).not.toHaveBeenCalled();
    const group = screen.getByLabelText('Group by');
    expect(within(group).queryByRole('option', { name: 'Initiative' })).toBeNull();
  });

  it('groups by initiative for a member, under every initiative the project is in', async () => {
    const a = makeProject(1, { name: 'Alpha' });
    const b = makeProject(2, { name: 'Beta' });
    setProjects([a, b]);
    api.fetchInitiatives.mockResolvedValue([
      { id: 'i1', name: 'Launch', projectIds: [a.id, b.id], archivedAt: null },
      { id: 'i2', name: 'Quality', projectIds: [a.id], archivedAt: null },
    ] as unknown as InitiativeDto[]);
    window.history.replaceState({}, '', '/roadmap?group=initiative');
    render(<Screen />);
    await waitFor(() => expect(screen.getAllByText('Launch').length).toBeGreaterThan(0));
    const text = screen
      .getAllByRole('row')
      .map((row) => row.textContent?.replace(/\s+/g, ' ').trim());
    expect(text.filter((t) => t?.includes('Alpha'))).toHaveLength(2);
    expect(text.filter((t) => t?.includes('Beta'))).toHaveLength(1);
  });

  it('filters by name, status and lead, and archived projects are left out', async () => {
    setProjects([
      makeProject(1, { name: 'Alpha', status: 'started', leadId: 'me' }),
      makeProject(2, { name: 'Beta', status: 'planned', leadId: null }),
      makeProject(3, { name: 'Gamma alpha', status: 'planned', leadId: 'me' }),
      makeProject(4, { name: 'Old alpha', archivedAt: '2026-01-01T00:00:00.000Z' }),
    ]);
    const user = userEvent.setup();
    render(<Screen />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    expect(projectRowNames()).toEqual(['Alpha', 'Beta', 'Gamma alpha']);
    await user.type(screen.getByRole('searchbox', { name: 'Filter by name' }), 'alpha');
    expect(projectRowNames()).toEqual(['Alpha', 'Gamma alpha']);
    await user.selectOptions(screen.getByLabelText('Status'), 'planned');
    expect(projectRowNames()).toEqual(['Gamma alpha']);
    await user.selectOptions(screen.getByLabelText('Lead'), 'none');
    expect(screen.getByText('No project matches these filters.')).toBeTruthy();
  });

  it('reads milestones only for the rows near the window and draws the markers', async () => {
    setProjects(many(500));
    api.fetchMilestones.mockImplementation(async (_workspace: string, projectId: string) => [
      { id: `m-${projectId}`, projectId, name: 'Beta', targetDate: day(60), sortOrder: 0 },
    ]);
    render(<Screen />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    await waitFor(() =>
      expect(screen.getAllByRole('img', { name: /^Milestone Beta, / }).length).toBeGreaterThan(0),
    );
    expect(api.fetchMilestones.mock.calls.length).toBeLessThan(60);
  });

  it('a milestone added elsewhere shows after the next store refresh', async () => {
    const p = makeProject(1, { name: 'Alpha', startDate: day(5), targetDate: day(30) });
    setProjects([p]);
    const { rerender } = render(<Screen />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    await waitFor(() => expect(api.fetchMilestones).toHaveBeenCalledTimes(1));
    expect(screen.queryAllByRole('img', { name: /^Milestone / })).toHaveLength(0);
    // The milestone is added by somebody else: the project itself does not change.
    api.fetchMilestones.mockResolvedValue([
      { id: 'm1', projectId: p.id, name: 'Gamma', targetDate: day(12), sortOrder: 0 },
    ]);
    setProjects([{ ...p }]);
    rerender(<Screen />);
    expect(await screen.findByRole('img', { name: /^Milestone Gamma, / })).toBeTruthy();
    expect(api.fetchMilestones).toHaveBeenCalledTimes(2);
  });

  it('a guest who asks for the initiative grouping gets no grouping', async () => {
    setProjects([makeProject(1, { name: 'Alpha' })]);
    window.history.replaceState({}, '', '/roadmap?group=initiative');
    render(<Screen as="guest" />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    expect((screen.getByLabelText('Group by') as HTMLSelectElement).value).toBe('none');
    expect(screen.queryAllByRole('row').some((row) => row.className === 'roadmap-group')).toBe(
      false,
    );
  });

  it('says so when the list could not be refreshed, and while it loads', async () => {
    setProjects([makeProject(1, { name: 'Alpha' })]);
    store.state = { ...store.state, failed: true };
    const { unmount } = render(<Screen />);
    expect((await screen.findByRole('status')).textContent).toBe(
      'The projects could not be refreshed. Showing the last list.',
    );
    unmount();
    store.state = { projects: [], byId: new Map(), ready: false, failed: false };
    render(<Screen />);
    expect(screen.getByText('Loading…')).toBeTruthy();
  });

  it('no live shape added', async () => {
    setProjects(many(50));
    render(<Screen />);
    await screen.findByRole('grid', { name: 'Roadmap timeline' });
    expect(shapesAsked).toEqual([]);
  });

  it.each(['light', 'dark'] as const)(
    'axe finds no violation on the screen in the %s theme',
    async (theme) => {
      document.documentElement.dataset.theme = theme;
      setProjects([
        ...many(60),
        makeProject(900, {
          name: 'Dated',
          status: 'completed',
          health: 'on_track',
          startDate: day(5),
          targetDate: day(25),
        }),
      ]);
      api.fetchMilestones.mockResolvedValue([
        { id: 'm1', projectId: 'x', name: 'Beta', targetDate: day(15), sortOrder: 0 },
      ]);
      window.history.replaceState({}, '', '/roadmap?group=team');
      const { container } = render(<Screen />);
      await screen.findByRole('grid', { name: 'Roadmap timeline' });
      await waitFor(() =>
        expect(screen.getAllByRole('img', { name: /^Milestone / }).length).toBeGreaterThan(0),
      );
      // Colour contrast needs real layout: the browser spec checks it. Everything else is checked here.
      const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
      expect(result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 120)}`)).toEqual(
        [],
      );
    },
  );
});
