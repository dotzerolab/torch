// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { SubIssues } from './SubIssues.tsx';
import { makeData, makeRow } from './testing.ts';

const data = makeData();

function setup(props: Partial<Parameters<typeof SubIssues>[0]> = {}) {
  render(
    <LocaleProvider locale="en">
      <SubIssues parent={undefined} subIssues={[]} done={0} data={data} {...props} />
    </LocaleProvider>,
  );
}

describe('SubIssues', () => {
  it('offers "Add sub-issue" even when the issue has none yet, and says it was pressed', async () => {
    const onAdd = vi.fn();
    setup({ onAdd });

    await userEvent.click(screen.getByRole('button', { name: 'Add sub-issue' }));

    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('keeps the list of sub-issues and puts the button after it', () => {
    setup({ subIssues: [makeRow(2), makeRow(3)], done: 1, onAdd: () => {} });

    expect(screen.getByTestId('sub-issue-progress')).toHaveTextContent('1 of 2 done');
    expect(screen.getByRole('button', { name: 'Add sub-issue' })).toBeInTheDocument();
  });

  it('draws nothing for an issue with no parent and no sub-issues when it cannot be added to', () => {
    setup();

    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add sub-issue' })).not.toBeInTheDocument();
  });
});
