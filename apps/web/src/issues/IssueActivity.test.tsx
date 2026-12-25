// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import type { SyncedActivity } from '../sync/collections.ts';
import { IssueActivity } from './IssueActivity.tsx';

const data = {
  statesById: new Map(),
  membersById: new Map([['m1', { id: 'm1', name: 'Ada' }]]),
  labelsById: new Map(),
} as unknown as Parameters<typeof IssueActivity>[0]['data'];

const row = (id: string, type: string, toValue: unknown): SyncedActivity => ({
  id,
  workspace_id: 'w1',
  team_id: 't1',
  issue_id: 'i1',
  actor_id: 'm1',
  client: 'import',
  type,
  field: null,
  from_value: null,
  to_value: toValue,
  created_at: '2026-12-01T10:00:00.000Z',
});

const imported = {
  source: 'Linear',
  identifier: 'ENG-12',
  url: 'https://linear.example.test/team/issue/ENG-12',
  createdAt: '2026-01-02T03:04:05.000Z',
  author: 'Eve',
  previousIdentifiers: ['OLD-3'],
  states: [
    { name: 'Todo', from: '2026-01-02T03:04:05.000Z', to: '2026-01-05T00:00:00.000Z' },
    { name: 'Doing', from: '2026-01-05T00:00:00.000Z', to: null },
  ],
};

function show(rows: SyncedActivity[], locale: 'en' | 'it' = 'en') {
  return render(
    <LocaleProvider locale={locale}>
      <IssueActivity activity={rows} data={data} />
    </LocaleProvider>,
  );
}

describe('IssueActivity for an imported issue', () => {
  it('says where the issue came from and keeps the other tool’s states in a closed details block', () => {
    show([row('a1', 'issue.imported', imported)]);

    const line = screen.getByTestId('activity-row');
    expect(line).toHaveTextContent('Ada imported this issue from Linear as ENG-12');
    const details = within(line).getByRole('group');
    expect(details.tagName).toBe('DETAILS');
    expect(details).not.toHaveAttribute('open');
    expect(within(details).getByText('What Linear had')).toBeInTheDocument();
    expect(details).toHaveTextContent('Created there on');
    expect(details).toHaveTextContent('by Eve');
    expect(details).toHaveTextContent('Earlier identifiers: OLD-3');
    expect(within(details).getAllByRole('listitem')).toHaveLength(2);
    expect(details).toHaveTextContent('Todo: from');
    expect(details).toHaveTextContent('Doing: since');
  });

  it('shows the words of the other tool as text: no link, no markup', () => {
    const { container } = show([
      row('a1', 'issue.imported', {
        ...imported,
        author: '<img src=x onerror=alert(1)> [click](javascript:alert(1))',
        previousIdentifiers: ['**bold**'],
        states: [{ name: '<b>Done</b>', from: null, to: null }],
      }),
    ]);

    // The address Linear gave is not shown as a link at all, and nothing in the lines is parsed.
    expect(container.querySelectorAll('a, img, b, strong')).toHaveLength(0);
    expect(container).toHaveTextContent(
      '<img src=x onerror=alert(1)> [click](javascript:alert(1))',
    );
    expect(container).toHaveTextContent('**bold**');
    expect(container).toHaveTextContent('<b>Done</b>');
  });

  it('draws no details block for a row that holds nothing to show', () => {
    show([row('a1', 'issue.imported', { identifier: 'ENG-1', states: [] })]);

    expect(screen.getByTestId('activity-row')).toHaveTextContent('as ENG-1');
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
  });

  it('a later import names the fields it changed', () => {
    show([row('a2', 'issue.import_updated', { fields: ['title', 'stateId'] })]);

    expect(screen.getByTestId('activity-row')).toHaveTextContent(
      'Ada updated this issue from a later import from Linear: the title, the state',
    );
  });

  it('speaks Italian', () => {
    show([row('a1', 'issue.imported', imported)], 'it');

    const line = screen.getByTestId('activity-row');
    expect(line).toHaveTextContent('Ada ha importato questa issue da Linear come ENG-12');
    expect(within(line).getByText("Cosa c'era in Linear")).toBeInTheDocument();
  });
});
