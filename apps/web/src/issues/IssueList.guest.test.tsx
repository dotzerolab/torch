// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DEFAULT_DISPLAY, type ViewDisplay } from '@torch/shared/views';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { IssueList } from './IssueList.tsx';
import { buildSections, type IssueRow } from './model/engine.ts';
import { SelectionProvider, useSelection } from './SelectionContext.tsx';
import { WithRole } from './test-shell.tsx';
import { makeData, makeRow } from './testing.ts';

// A guest edits only the issues they created: the rows of the guest ('me') are theirs, the others are a member's.
const data = makeData();
const ctx = { meId: 'me', today: '2026-11-26', states: data.statesById };
const display: ViewDisplay = {
  ...DEFAULT_DISPLAY,
  group: 'none',
  properties: ['priority', 'identifier', 'state', 'labels', 'estimate', 'due', 'assignee'],
};
const own = (n: number) => makeRow(n, { creator_id: 'me' });
const theirs = (n: number) => makeRow(n, { creator_id: 'a-member' });

function Selected() {
  const { ids } = useSelection();
  return <p data-testid="selected">{[...ids].sort().join(',')}</p>;
}

function Harness({
  who,
  rows,
  grouped = false,
  onRename = () => {},
  onUpdate = () => {},
  onDropIssue = () => {},
}: {
  who: SessionWorkspace['role'];
  rows: IssueRow[];
  grouped?: boolean;
  onRename?: (row: IssueRow, title: string) => void;
  onUpdate?: (row: IssueRow, patch: unknown) => void;
  onDropIssue?: (row: IssueRow, patch: unknown) => void;
}) {
  const shown = grouped ? { ...display, group: 'state' as const } : display;
  const sections = buildSections(rows, {}, shown, ctx);
  return (
    <LocaleProvider locale="en">
      <WithRole as={who}>
        <SelectionProvider>
          <Selected />
          <IssueList
            sections={sections}
            display={shown}
            data={data}
            meId="me"
            today="2026-11-26"
            teamKey="ENG"
            initialRect={{ width: 900, height: 600 }}
            onOpen={() => {}}
            onRename={onRename}
            onUpdate={onUpdate as never}
            onDropIssue={onDropIssue as never}
          />
        </SelectionProvider>
      </WithRole>
    </LocaleProvider>
  );
}

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 900 });
});

describe('IssueList for a guest', () => {
  it("an issue row of somebody else's issue has no picker and no drag handle; the guest's own row has all of them", () => {
    render(<Harness who="guest" rows={[own(1), theirs(2)]} />);

    const mine = within(screen.getByTestId('issue-1'));
    for (const name of [/Priority/, /State/, /Labels/, /Estimate/, /Due date/, /Assignee/]) {
      expect(mine.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(mine.getByRole('button', { name: /Move/ })).toBeInTheDocument();
    // Somebody else's row is read-only: every value is plain text, there is nothing to press.
    expect(within(screen.getByTestId('issue-2')).queryAllByRole('button')).toEqual([]);
    expect(screen.getByTestId('issue-2')).toHaveTextContent('ENG-2');
    expect(screen.getByTestId('issue-2')).toHaveTextContent('Issue 2');
  });

  it("F2 starts no rename on somebody else's issue, and double click neither; the guest's own issue renames", async () => {
    const onRename = vi.fn();
    render(<Harness who="guest" rows={[theirs(1), own(2)]} onRename={onRename} />);

    await userEvent.keyboard('j{F2}');
    expect(screen.queryByTestId('issue-title-input-1')).not.toBeInTheDocument();
    await userEvent.dblClick(screen.getByTestId('issue-title-1'));
    expect(screen.queryByTestId('issue-title-input-1')).not.toBeInTheDocument();

    await userEvent.keyboard('j{F2}');
    expect(screen.getByTestId('issue-title-input-2')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.dblClick(screen.getByTestId('issue-title-2'));
    expect(screen.getByTestId('issue-title-input-2')).toBeInTheDocument();
  });

  it("the property keys open no picker on somebody else's issue, and do on the guest's own", async () => {
    render(<Harness who="guest" rows={[theirs(1), own(2)]} />);

    await userEvent.keyboard('jp');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}j');
    await userEvent.keyboard('p');
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it("a click on somebody else's issue does not select it, so the bulk bar never mixes the two", async () => {
    render(<Harness who="guest" rows={[own(1), theirs(2)]} />);

    await userEvent.click(screen.getByTestId('issue-1'));
    expect(screen.getByTestId('selected')).toHaveTextContent('i1');
    await userEvent.click(screen.getByTestId('issue-2'));

    expect(screen.getByTestId('selected').textContent).toBe('');
  });

  it('x and a shift range skip the issues a guest may not edit', async () => {
    render(<Harness who="guest" rows={[theirs(1), own(2), theirs(3), own(4)]} />);

    const user = userEvent.setup();

    // The first row is somebody else's: x selects nothing.
    await user.keyboard('jx');
    expect(screen.getByTestId('selected').textContent).toBe('');

    await user.click(screen.getByTestId('issue-2'));
    await user.keyboard('{Shift>}');
    await user.click(screen.getByTestId('issue-4'));
    await user.keyboard('{/Shift}');

    // i3 lies between the two and is a member's: the range holds only what the guest may change.
    expect(screen.getByTestId('selected')).toHaveTextContent('i2,i4');
  });

  it('the checkbox of a section selects only the issues of the section a guest may edit', async () => {
    // Todo holds i1 (the guest's) and i3 (a member's); In Progress holds only a member's issue.
    render(<Harness who="guest" rows={[own(1), theirs(2), theirs(3)]} grouped />);

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Todo' }));
    expect(screen.getByTestId('selected')).toHaveTextContent('i1');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select In Progress' }));

    expect(screen.getByTestId('selected')).toHaveTextContent('i1');
    expect(screen.getByTestId('selected').textContent).not.toContain('i2');
    expect(screen.getByTestId('selected').textContent).not.toContain('i3');
  });

  it('the count of a section holds every issue in it; the checkbox of a section with nothing to select is off', () => {
    render(<Harness who="guest" rows={[own(1), theirs(2), theirs(3)]} grouped />);

    // Todo holds i1 and i3, In Progress holds i2: the counts are what the person sees, not what they may edit.
    expect(screen.getByRole('heading', { name: 'Todo2' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'In Progress1' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Todo' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Select In Progress' })).toBeDisabled();
  });

  it("the change of a value on somebody else's issue is never handed to the screen", async () => {
    const onUpdate = vi.fn();
    render(<Harness who="guest" rows={[theirs(1)]} onUpdate={onUpdate} />);

    await userEvent.keyboard('jp');

    expect(onUpdate).not.toHaveBeenCalled();
  });

  it.each(['owner', 'admin', 'member'] as const)(
    '%s: every row keeps its pickers, drag handle, rename and selection',
    async (role) => {
      render(<Harness who={role} rows={[own(1), theirs(2)]} />);

      for (const id of ['issue-1', 'issue-2']) {
        const row = within(screen.getByTestId(id));
        expect(row.getByRole('button', { name: /Priority/ })).toBeInTheDocument();
        expect(row.getByRole('button', { name: /Move/ })).toBeInTheDocument();
      }
      await userEvent.click(screen.getByTestId('issue-2'));
      expect(screen.getByTestId('selected')).toHaveTextContent('i2');
      await userEvent.dblClick(screen.getByTestId('issue-title-2'));
      expect(screen.getByTestId('issue-title-input-2')).toBeInTheDocument();
    },
  );
});
