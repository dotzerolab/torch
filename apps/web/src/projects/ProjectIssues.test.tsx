// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { makeData, makeRow } from '../issues/testing.ts';
import { makeProject, makeTeam } from '../planning/testing.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';

const state = vi.hoisted(() => ({ rows: [] as unknown[], ready: true, reload: vi.fn() }));
vi.mock('./useProjectIssues.ts', async () => {
  const { makeData } = await import('../issues/testing.ts');
  return {
    useProjectIssues: () => ({
      remote: { data: [], status: 'ready', reload: state.reload },
      rows: state.rows,
      data: makeData(),
      names: new Map(),
      ready: state.ready,
    }),
  };
});
const api = vi.hoisted(() => ({ patchIssue: vi.fn() }));
vi.mock('../planning/projects-api.ts', () => api);
const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../navigation.ts', async (original) => ({
  ...(await original<typeof import('../navigation.ts')>()),
  navigate: nav.navigate,
}));

const { ProjectIssues } = await import('./ProjectIssues.tsx');

const ENG = makeTeam('ENG');
function Screen() {
  const shell: ShellState = {
    workspace: { id: 'w', name: 'Workspace', slug: 'ws', memberId: 'me', role: 'member' },
    teams: [ENG],
    teamsReady: true,
    team: ENG,
  };
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <ShellContext.Provider value={shell}>
          <ProjectIssues project={makeProject(1)} />
        </ShellContext.Provider>
      </ToastProvider>
    </LocaleProvider>
  );
}

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 900 });
});
beforeEach(() => {
  window.history.replaceState({}, '', '/projects/x?tab=issues');
  state.rows = [makeRow(1), makeRow(2)];
  state.ready = true;
  api.patchIssue.mockReset();
  nav.navigate.mockClear();
});
afterEach(() => cleanup());

describe('ProjectIssues', () => {
  it('lists the issues of the project in the issue list', () => {
    render(<Screen />);
    expect(screen.getByText('ENG-1')).toBeTruthy();
    expect(screen.getByText('ENG-2')).toBeTruthy();
    expect(makeData().ready).toBe(true);
  });

  it('says so when the project has no issue', () => {
    state.rows = [];
    render(<Screen />);
    expect(screen.getByText('No issues in this project yet.')).toBeTruthy();
  });

  it('opens an issue on its own page', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(screen.getByText('ENG-1'));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/issues/ENG-1'));
  });
});
