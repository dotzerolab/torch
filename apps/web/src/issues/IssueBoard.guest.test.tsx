// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DEFAULT_DISPLAY, type ViewDisplay } from '@torch/shared/views';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { IssueBoard } from './IssueBoard.tsx';
import { buildSections, type IssueRow } from './model/engine.ts';
import { SelectionProvider, useSelection } from './SelectionContext.tsx';
import { WithRole } from './test-shell.tsx';
import { makeData, makeRow } from './testing.ts';

// A guest edits only the issues they created: the cards of the guest ('me') are theirs, the others are a member's.
const data = makeData();
const ctx = { meId: 'me', today: '2026-11-26', states: data.statesById };
const display: ViewDisplay = { ...DEFAULT_DISPLAY, layout: 'board' };
const own = (n: number) => makeRow(n, { creator_id: 'me' });
const theirs = (n: number) => makeRow(n, { creator_id: 'a-member' });

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 300 });
});

function Selected() {
  const { ids } = useSelection();
  return <p data-testid="selected">{[...ids].sort().join(',')}</p>;
}

function Harness({ who, rows }: { who: SessionWorkspace['role']; rows: IssueRow[] }) {
  const sections = buildSections(rows, {}, display, ctx);
  return (
    <LocaleProvider locale="en">
      <WithRole as={who}>
        <SelectionProvider>
          <Selected />
          <IssueBoard
            sections={sections}
            display={display}
            data={data}
            meId="me"
            today="2026-11-26"
            teamKey="ENG"
            initialRect={{ width: 300, height: 600 }}
            onOpen={() => {}}
            onRename={() => {}}
            onUpdate={() => {}}
            onDropIssue={() => {}}
          />
        </SelectionProvider>
      </WithRole>
    </LocaleProvider>
  );
}

describe('IssueBoard for a guest', () => {
  it("a board card of somebody else's issue is not draggable and has nothing to press, the guest's own is and has", () => {
    render(<Harness who="guest" rows={[own(1), theirs(3)]} />);

    const mine = within(screen.getByTestId('issue-1'));
    expect(mine.getByRole('button', { name: /Move/ })).toBeInTheDocument();
    expect(mine.getByRole('button', { name: 'Priority' })).toBeInTheDocument();
    expect(mine.getByRole('button', { name: 'Assignee' })).toBeInTheDocument();
    const other = screen.getByTestId('issue-3');
    expect(within(other).queryAllByRole('button')).toEqual([]);
    expect(other).toHaveTextContent('Issue 3');
  });

  it("F2 and the property keys do nothing on somebody else's card, and a click does not select it", async () => {
    render(<Harness who="guest" rows={[theirs(1), own(3)]} />);

    await userEvent.keyboard('j{F2}');
    expect(screen.queryByTestId('issue-title-input-1')).not.toBeInTheDocument();
    await userEvent.keyboard('p');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('issue-1'));
    expect(screen.getByTestId('selected').textContent).toBe('');

    await userEvent.click(screen.getByTestId('issue-3'));
    expect(screen.getByTestId('selected')).toHaveTextContent('i3');
    await userEvent.keyboard('{F2}');
    expect(screen.getByTestId('issue-title-input-3')).toBeInTheDocument();
  });

  it.each(['owner', 'admin', 'member'] as const)(
    '%s: every card keeps its handle, pickers and selection',
    async (role) => {
      render(<Harness who={role} rows={[own(1), theirs(3)]} />);

      for (const id of ['issue-1', 'issue-3']) {
        const card = within(screen.getByTestId(id));
        expect(card.getByRole('button', { name: /Move/ })).toBeInTheDocument();
        expect(card.getByRole('button', { name: 'Priority' })).toBeInTheDocument();
      }
      await userEvent.click(screen.getByTestId('issue-3'));
      expect(screen.getByTestId('selected')).toHaveTextContent('i3');
    },
  );
});
