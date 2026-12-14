// @vitest-environment jsdom
// The project and the milestone of an issue on the screens: the property of the panel, the picker, the chip of a row, the
// filter, the grouping, the bulk change and the draft of a new issue.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ViewFilter } from '@torch/shared/views';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { CreateIssueDialog } from './CreateIssueDialog.tsx';
import type { TeamData } from './data.ts';
import { FilterBar } from './FilterBar.tsx';
import { IssuePanelView } from './IssuePanelView.tsx';
import { IssuesView } from './IssuesView.tsx';
import type { IssueRow } from './model/engine.ts';
import { makeData, makeProjectData, makeRow } from './testing.ts';
import { useViewState } from './useViewState.ts';

vi.mock('../settings/admin-api.ts', () => ({
  adminApi: { mentionCandidates: vi.fn(async () => ({ members: [] })) },
}));
const api = vi.hoisted(() => ({ fetchMilestones: vi.fn() }));
vi.mock('../planning/projects-api.ts', () => api);

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 900 });
});
beforeEach(() => {
  api.fetchMilestones.mockReset();
  api.fetchMilestones.mockResolvedValue([
    {
      id: 'ms1',
      projectId: 'p1',
      name: 'Beta release',
      targetDate: null,
      issues: 0,
      done: 0,
      sortOrder: 1,
    },
    { id: 'ms2', projectId: 'p1', name: 'GA', targetDate: null, issues: 0, done: 0, sortOrder: 2 },
  ]);
});
afterEach(() => window.localStorage.clear());

function panel(data: TeamData, row = makeRow(3, { project_id: 'p1' })) {
  const onUpdate = vi.fn();
  const user = userEvent.setup();
  const view = (current: IssueRow) => (
    <LocaleProvider locale="en">
      <IssuePanelView
        row={current}
        data={data}
        teamName="Engineering"
        teamKey="ENG"
        meId="me"
        today="2026-12-22"
        variant="peek"
        description="Text"
        subscribed={false}
        error={null}
        onUpdate={onUpdate}
        onSaveDescription={vi.fn().mockResolvedValue(undefined)}
        onToggleSubscribe={vi.fn()}
        onSetArchived={vi.fn()}
        onCopy={vi.fn()}
        onClose={vi.fn()}
      />
    </LocaleProvider>
  );
  const utils = render(view(row));
  return { user, onUpdate, rerender: (next: IssueRow) => utils.rerender(view(next)) };
}
const properties = () => screen.getByRole('group', { name: 'Properties' });

describe('the project in the issue panel', () => {
  it('the picker offers only projects that include the issue\'s team, not archived, and "No project"', async () => {
    const { user, onUpdate } = panel(makeProjectData(), makeRow(3, { project_id: null }));
    await user.click(within(properties()).getByRole('button', { name: /^Project/ }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No project',
      'Apollo',
      'Beta',
    ]);
    await user.click(screen.getByRole('option', { name: 'Beta' }));
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ projectId: 'p2' });
  });

  it('keeps the project the issue is in listed even when it is archived, so the value is not blank', async () => {
    const { user } = panel(makeProjectData(), makeRow(3, { project_id: 'p4' }));
    const button = within(properties()).getByRole('button', { name: /^Project/ });
    expect(button).toHaveTextContent('Old');
    await user.click(button);
    // The archived project stays, marked as archived, so the value can be seen and left.
    expect(screen.getByRole('option', { name: /^Old/ })).toHaveTextContent('Archived');
  });

  it('"No project" takes the issue out of its project', async () => {
    const { user, onUpdate } = panel(makeProjectData());
    await user.click(within(properties()).getByRole('button', { name: /^Project/ }));
    await user.click(screen.getByRole('option', { name: 'No project' }));
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ projectId: null });
  });

  it('a workspace whose projects are not known shows no project control at all', () => {
    panel(makeData());
    expect(within(properties()).queryByRole('button', { name: /^Project/ })).toBeNull();
  });

  it("the milestone is a property of an issue that has a project, and lists that project's milestones", async () => {
    const { user, onUpdate } = panel(
      makeProjectData(),
      makeRow(3, { project_id: 'p1', project_milestone_id: 'ms1' }),
    );
    const button = within(properties()).getByRole('button', { name: /^Milestone/ });
    await waitFor(() => expect(button).toHaveTextContent('Beta release'));
    expect(api.fetchMilestones).toHaveBeenCalledWith('w', 'p1');
    await user.click(button);
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No milestone',
      'Beta release',
      'GA',
    ]);
    await user.click(screen.getByRole('option', { name: 'GA' }));
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({ projectMilestoneId: 'ms2' });
  });

  it('an issue without a project has no milestone control', () => {
    panel(makeProjectData(), makeRow(3, { project_id: null }));
    expect(within(properties()).queryByRole('button', { name: /^Milestone/ })).toBeNull();
  });

  it('changing the project resets the milestone control', async () => {
    const { rerender } = panel(
      makeProjectData(),
      makeRow(3, { project_id: 'p1', project_milestone_id: 'ms1' }),
    );
    const button = within(properties()).getByRole('button', { name: /^Milestone/ });
    await waitFor(() => expect(button).toHaveTextContent('Beta release'));
    // What the write leaves on the row: the other project, and the server has cleared the milestone.
    rerender(makeRow(3, { project_id: 'p2', project_milestone_id: null }));
    await waitFor(() =>
      expect(within(properties()).getByRole('button', { name: /^Milestone/ })).toHaveTextContent(
        'No milestone',
      ),
    );
    expect(api.fetchMilestones).toHaveBeenLastCalledWith('w', 'p2');
  });

  it('a 422 project_not_available is said in words', () => {
    expect(
      mutationErrorMessage('en', new ApiError(422, 'project_not_available', 'x'), 'issue'),
    ).toBe('This project cannot take issues of this team.');
    expect(mutationErrorMessage('en', new ApiError(422, 'milestone_mismatch', 'x'), 'issue')).toBe(
      "The milestone does not belong to the issue's project.",
    );
  });
});

function Bar({
  initial = {},
  onChange = () => {},
}: {
  initial?: ViewFilter;
  onChange?: (f: ViewFilter) => void;
}) {
  const [filter, setFilter] = useState<ViewFilter>(initial);
  return (
    <LocaleProvider locale="en">
      <FilterBar
        filter={filter}
        data={makeProjectData()}
        meId="me"
        onChange={(next) => {
          onChange(next);
          setFilter(next);
        }}
      />
    </LocaleProvider>
  );
}

describe('the project filter', () => {
  it('filter project: none', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Bar onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('button', { name: 'Project' }));
    await user.click(screen.getByRole('option', { name: 'No project' }));
    expect(onChange).toHaveBeenLastCalledWith({ project: ['none'] });
    expect(screen.getByText('Project: No project')).toBeInTheDocument();
  });

  it('offers the projects the person sees, by name, and shows the choice by name', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Bar onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('button', { name: 'Project' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No project',
      'Apollo',
      'Beta',
      'Other',
      'OldArchived',
    ]);
    await user.click(screen.getByRole('option', { name: 'Apollo' }));
    expect(onChange).toHaveBeenLastCalledWith({ project: ['p1'] });
    expect(screen.getByText('Project: Apollo')).toBeInTheDocument();
  });

  it('a project that is not loaded shows as loading, never as a name that was guessed', () => {
    render(<Bar initial={{ project: ['gone'] }} />);
    expect(screen.queryByText('Project: Apollo')).toBeNull();
    expect(screen.getByText(/^Project:/)).toBeInTheDocument();
  });

  it('there is no project filter while the projects are not known', async () => {
    const user = userEvent.setup();
    render(
      <LocaleProvider locale="en">
        <FilterBar filter={{}} data={makeData()} meId="me" onChange={() => {}} />
      </LocaleProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Filter' }));
    expect(screen.queryByRole('button', { name: 'Project' })).toBeNull();
  });
});

type Update = (row: IssueRow, patch: unknown) => Promise<void>;
function Screen({
  rows,
  data,
  onBulkUpdate = async () => {},
}: {
  rows: IssueRow[];
  data: TeamData;
  onBulkUpdate?: Update;
}) {
  const view = useViewState('t');
  return (
    <LocaleProvider locale="en">
      <ToastProvider>
        <IssuesView
          rows={rows}
          data={data}
          meId="me"
          today="2026-12-22"
          teamKey="ENG"
          teamName="Engineering"
          view={view}
          error={null}
          initialRect={{ width: 900, height: 600 }}
          onOpen={() => {}}
          onRename={() => {}}
          onUpdate={() => {}}
          onBulkUpdate={onBulkUpdate as never}
          onBulkArchive={async () => {}}
        />
      </ToastProvider>
    </LocaleProvider>
  );
}

describe('the project in a list of issues', () => {
  beforeEach(() => window.history.replaceState({}, '', '/teams/ENG'));
  const rows = [
    makeRow(1, { project_id: 'p2' }),
    makeRow(2, { project_id: 'p1' }),
    makeRow(3, { project_id: null }),
  ];

  it('a row shows its project as a chip when the project property is on', () => {
    window.history.replaceState({}, '', '/teams/ENG?props=identifier,project');
    render(<Screen rows={rows} data={makeProjectData()} />);
    expect(within(screen.getByTestId('issue-1')).getByText('Beta')).toBeInTheDocument();
    expect(within(screen.getByTestId('issue-2')).getByText('Apollo')).toBeInTheDocument();
    expect(within(screen.getByTestId('issue-3')).queryByText(/Apollo|Beta/)).toBeNull();
  });

  it('a project the person cannot see is never named on a row', () => {
    window.history.replaceState({}, '', '/teams/ENG?props=identifier,project');
    render(<Screen rows={[makeRow(1, { project_id: 'unknown' })]} data={makeProjectData()} />);
    expect(screen.queryByText('unknown')).toBeNull();
  });

  it('group by project names the groups and puts "No project" last', () => {
    window.history.replaceState({}, '', '/teams/ENG?group=project');
    render(<Screen rows={rows} data={makeProjectData()} />);
    const headings = screen
      .getAllByRole('heading', { level: 2 })
      .map((heading) => heading.textContent ?? '');
    const order = ['Apollo', 'Beta', 'No project'].map((name) =>
      headings.findIndex((text) => text.includes(name)),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order[2]).toBe(headings.length - 1);
  });

  it('while the projects are not known, a link that asks for them falls back to the state grouping', () => {
    window.history.replaceState({}, '', '/teams/ENG?group=project');
    render(<Screen rows={rows} data={makeData()} />);
    expect(screen.queryByText('No project')).toBeNull();
    expect(screen.getAllByText('Todo').length).toBeGreaterThan(0);
  });

  it('the display menu offers the project grouping and property only when projects are known', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Screen rows={rows} data={makeProjectData()} />);
    await user.click(screen.getByRole('button', { name: 'Display' }));
    expect(screen.getByRole('option', { name: 'Project' })).toBeInTheDocument();
    expect(screen.getByLabelText('Project')).toBeInTheDocument();
    unmount();
    render(<Screen rows={rows} data={makeData()} />);
    await user.click(screen.getByRole('button', { name: 'Display' }));
    expect(screen.queryByRole('option', { name: 'Project' })).toBeNull();
    expect(screen.queryByLabelText('Project')).toBeNull();
  });

  it('the bulk bar sets the project of every selected issue, one write each, offering only projects of every team selected', async () => {
    const user = userEvent.setup();
    const onBulkUpdate = vi.fn(async () => {});
    render(<Screen rows={rows} data={makeProjectData()} onBulkUpdate={onBulkUpdate} />);
    await user.keyboard('jxjx');
    const bar = screen.getByRole('toolbar', { name: 'Change the selected issues' });
    await user.click(within(bar).getByRole('button', { name: 'Project' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No project',
      'Apollo',
      'Beta',
    ]);
    await user.click(screen.getByRole('option', { name: 'Beta' }));
    await waitFor(() => expect(onBulkUpdate).toHaveBeenCalledTimes(2));
    expect(onBulkUpdate).toHaveBeenCalledWith(expect.anything(), { projectId: 'p2' });
  });

  it('the bulk bar has no project button while the projects are not known', async () => {
    const user = userEvent.setup();
    render(<Screen rows={rows} data={makeData()} />);
    await user.keyboard('jx');
    const bar = screen.getByRole('toolbar', { name: 'Change the selected issues' });
    expect(within(bar).queryByRole('button', { name: 'Project' })).toBeNull();
  });
});

describe('the project in the new issue dialog', () => {
  const TEAM = { id: 't', workspaceId: 'w', key: 'ENG', name: 'Engineering' };
  function dialog(data: TeamData, mode?: 'template') {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(
      <LocaleProvider locale="en">
        <CreateIssueDialog
          team={TEAM}
          data={data}
          meId="me"
          today="2026-12-02"
          initial={{}}
          {...(mode ? { mode } : {})}
          onCreate={onCreate}
          onClose={vi.fn()}
        />
      </LocaleProvider>,
    );
    return { user, onCreate };
  }

  it('picks a project, then one of its milestones, and sends both', async () => {
    const { user, onCreate } = dialog(makeProjectData());
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'Ship it');
    const props = screen.getByRole('group', { name: 'Properties' });
    expect(within(props).queryByRole('button', { name: /^Milestone/ })).toBeNull();
    await user.click(within(props).getByRole('button', { name: /^Project/ }));
    await user.click(screen.getByRole('option', { name: 'Apollo' }));
    await user.click(await within(props).findByRole('button', { name: /^Milestone/ }));
    await user.click(await screen.findByRole('option', { name: 'GA' }));
    await user.click(screen.getByRole('button', { name: 'Create issue' }));
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Ship it', projectId: 'p1', projectMilestoneId: 'ms2' }),
    );
  });

  it('changing the project resets the milestone', async () => {
    const { user, onCreate } = dialog(makeProjectData());
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'Ship it');
    const props = screen.getByRole('group', { name: 'Properties' });
    await user.click(within(props).getByRole('button', { name: /^Project/ }));
    await user.click(screen.getByRole('option', { name: 'Apollo' }));
    await user.click(await within(props).findByRole('button', { name: /^Milestone/ }));
    await user.click(await screen.findByRole('option', { name: 'GA' }));
    await user.click(within(props).getByRole('button', { name: /^Project/ }));
    await user.click(screen.getByRole('option', { name: 'Beta' }));
    expect(within(props).getByRole('button', { name: /^Milestone/ })).toHaveTextContent(
      'No milestone',
    );
    await user.click(screen.getByRole('button', { name: 'Create issue' }));
    const sent = onCreate.mock.calls[0]?.[0];
    expect(sent).toMatchObject({ projectId: 'p2' });
    expect(sent).not.toHaveProperty('projectMilestoneId');
  });

  it('a template has no project, and a workspace without known projects has no project control', () => {
    dialog(makeProjectData(), 'template');
    expect(
      within(screen.getByRole('group', { name: 'Properties' })).queryByRole('button', {
        name: /^Project/,
      }),
    ).toBeNull();
  });

  it('no project control while the projects are not known', () => {
    dialog(makeData());
    expect(
      within(screen.getByRole('group', { name: 'Properties' })).queryByRole('button', {
        name: /^Project/,
      }),
    ).toBeNull();
  });
});
