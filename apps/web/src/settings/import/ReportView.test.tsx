// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  ImportNoteCode,
  ImportNoteCount,
  ImportNotesPage,
  ImportNoteView,
  ImportReport,
} from '@torch/shared/import-access';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../design/locale.tsx';
import { emptyCounts, report as reportOf, run, slowMocks } from './fixtures.ts';
import { NO_PENDING, type Pending } from './pending.ts';

const api = vi.hoisted(() => ({ fetchImportNotes: vi.fn() }));
vi.mock('./api.ts', () => api);
vi.mock('../../comments/useMembers.ts', () => ({
  useMembers: () => ({
    members: [],
    byId: new Map([['m1', { id: 'm1', name: 'Ada Admin' }]]),
    ready: true,
    nameOf: (id: string) => id,
  }),
}));
slowMocks(api);

const { ReportView } = await import('./ReportView.tsx');

const note = (code: ImportNoteCode, over: Partial<ImportNoteView> = {}): ImportNoteView => ({
  id: `${code}-${Math.random().toString(36).slice(2, 8)}`,
  code,
  severity: 'warning',
  kind: 'issue',
  teamExternalId: 'tx1',
  identifier: 'ENG-1',
  url: null,
  data: {},
  ...over,
});
const page = (notes: ImportNoteView[], extra: Partial<ImportNotesPage> = {}): ImportNotesPage => ({
  notes,
  hidden: 0,
  nextCursor: null,
  ...extra,
});
const empty = page([]);

/** What `serveNotes` serves, counted: the report says how many lines each code has, the screen reads them only when asked. */
let served: ImportNoteCount[] = [];

/** Notes by code; every other code has none. The report of `show` carries the counts of what is served here. */
function serveNotes(byCode: Partial<Record<ImportNoteCode, ImportNotesPage | ImportNotesPage[]>>) {
  const given = new Map<string, number>();
  served = Object.entries(byCode).map(([code, entry]) => {
    const pages = Array.isArray(entry) ? entry : entry ? [entry] : [];
    return {
      code: code as ImportNoteCode,
      visible: pages.reduce((sum, p) => sum + p.notes.length, 0),
      hidden: pages[0]?.hidden ?? 0,
    };
  });
  api.fetchImportNotes.mockImplementation(
    async (_ws: string, _run: string, opts: { code?: string; cursor?: string } = {}) => {
      const entry = byCode[opts.code as ImportNoteCode];
      if (!entry) return empty;
      if (!Array.isArray(entry)) return entry;
      const n = given.get(opts.code as string) ?? 0;
      given.set(opts.code as string, n + 1);
      return entry[Math.min(n, entry.length - 1)] ?? empty;
    },
  );
}

const ENG = {
  externalId: 'tx1',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  effectivePrivate: false,
  blocked: false,
  members: 8,
  pending: 0,
};
const OPS = {
  ...ENG,
  externalId: 'tx2',
  key: 'OPS',
  name: 'Operations',
  private: true,
  effectivePrivate: true,
};

const exposure = (teamExternalId = 'tx1'): ImportReport['exposure'][number] => ({
  teamExternalId,
  sees: ['m1', 'm2', 'm3'],
  extra: [
    { memberId: 'm8', name: 'Una Rossi', why: 'no_linear_account' },
    { memberId: 'm9', name: 'Guido Verdi', why: 'cannot_see_it_there' },
  ],
  pending: [],
});

type Props = Parameters<typeof ReportView>[0];
function show(over: Partial<Props> = {}, locale: 'en' | 'it' = 'en') {
  const given = over.report ?? reportOf({ teams: [ENG, OPS] });
  const props: Props = {
    workspaceId: 'w1',
    workspaceName: 'Acme Foods',
    run: run(),
    report: given.noteCounts.length > 0 ? given : { ...given, noteCounts: served },
    mode: 'check',
    confirmed: false,
    onConfirmedChange: vi.fn(),
    conflicts: 'keep_local',
    onConflictsChange: vi.fn(),
    onImport: vi.fn(async () => {}),
    pending: NO_PENDING,
    onPendingChange: vi.fn(),
    onRecheck: vi.fn(),
    importError: null,
    ...over,
  };
  props.report = over.report
    ? over.report.noteCounts.length > 0
      ? over.report
      : { ...over.report, noteCounts: served }
    : props.report;
  render(
    <LocaleProvider locale={locale}>
      <ReportView {...props} />
    </LocaleProvider>,
  );
  return props;
}

/** A closed group is one line with its title and number of lines: its lines are read when it is opened. */
const openGroup = async (title: string | RegExp) =>
  userEvent.click(await screen.findByText(title, { selector: 'summary' }));

const importButton = () => screen.getByRole('button', { name: 'Import' });

beforeEach(() => {
  served = [];
  api.fetchImportNotes.mockReset();
  serveNotes({});
});
afterEach(cleanup);

describe('ReportView: the order and what blocks', () => {
  it('shows the blockers first, then the counts, who will see what, the people and the notes', async () => {
    serveNotes({
      team_key_taken: page([
        note('team_key_taken', { severity: 'blocker', identifier: 'ENG', kind: 'team' }),
      ]),
    });
    show({
      report: reportOf({
        teams: [ENG],
        blockers: 1,
        exposure: [exposure()],
        people: [
          { externalId: 'u1', name: 'Una Rossi', how: 'new', active: false, mayJoinPrivate: false },
        ],
        peopleTotal: 1,
        counts: {
          ...emptyCounts(),
          issue: { found: 3, create: 3, update: 0, same: 0, conflict: 0, skipped: 0 },
        },
      }),
    });

    await screen.findByText(/Another team here already uses this key/);
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings.slice(0, 4)).toEqual([
      'Problems to fix first',
      'What is in Linear',
      'Who will see what',
      'People',
    ]);
  });

  it('keeps Import disabled with a blocker', async () => {
    serveNotes({
      team_key_invalid: page([note('team_key_invalid', { severity: 'blocker', kind: 'team' })]),
    });
    show({ report: reportOf({ teams: [ENG], blockers: 1 }) });

    await screen.findByText(/The key of this team cannot be used here/);
    expect(importButton()).toBeDisabled();
  });

  it('keeps Import disabled while an exposure is not confirmed, and lets it through once it is', async () => {
    const confirmedProps = show({
      report: reportOf({ teams: [ENG], blockers: 1, exposure: [exposure()] }),
      confirmed: true,
    });
    expect(confirmedProps.onImport).not.toHaveBeenCalled();
    expect(importButton()).toBeEnabled();
    cleanup();

    show({
      report: reportOf({ teams: [ENG], blockers: 1, exposure: [exposure()] }),
      confirmed: false,
    });
    expect(importButton()).toBeDisabled();
    expect(
      screen.getByRole('checkbox', { name: /I have read who will see what/ }),
    ).not.toBeChecked();
  });

  it('a blocker nobody listed (it is in a team this reader cannot see) still keeps Import off', async () => {
    show({
      report: reportOf({ teams: [ENG], blockers: 2, exposure: [exposure()] }),
      confirmed: true,
    });

    await waitFor(() => expect(importButton()).toBeDisabled());
    expect(screen.getByText(/There is a problem in a team you cannot see/)).toBeInTheDocument();
  });

  it('asks for the tick from the same row of the table, and tells the confirm callback', async () => {
    const props = show({ report: reportOf({ teams: [ENG], blockers: 1, exposure: [exposure()] }) });

    await userEvent.click(screen.getByRole('checkbox', { name: /I have read who will see what/ }));

    expect(props.onConfirmedChange).toHaveBeenCalledWith(true);
  });
});

describe('ReportView: starting the import', () => {
  it('asks first, naming the teams and the people, with Cancel first, and imports only on the last button', async () => {
    const props = show({
      report: reportOf({ teams: [ENG, OPS], blockers: 1, exposure: [exposure()] }),
      confirmed: true,
    });

    await userEvent.click(importButton());

    const dialog = await screen.findByRole('dialog', {
      name: 'Import these teams into Acme Foods?',
    });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    // The question names the workspace it writes into, in the title and in the text: a person with two workspaces must see it.
    expect(dialog).toHaveTextContent('writes into Acme Foods');
    expect(dialog).toHaveTextContent('Engineering (ENG)');
    expect(dialog).toHaveTextContent('Operations (OPS)');
    expect(dialog).toHaveTextContent('Una Rossi');
    expect(dialog).toHaveTextContent('Guido Verdi');
    expect(props.onImport).not.toHaveBeenCalled();
    const buttons = within(dialog)
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(buttons.indexOf('Cancel')).toBeLessThan(buttons.indexOf('Import now'));

    await userEvent.click(within(dialog).getByRole('button', { name: 'Import now' }));
    expect(props.onImport).toHaveBeenCalledTimes(1);
  });

  it('Cancel closes the question and imports nothing', async () => {
    const props = show({ report: reportOf({ teams: [ENG] }) });

    await userEvent.click(importButton());
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(props.onImport).not.toHaveBeenCalled();
  });

  it('shows what the server said when the import is refused, in plain words', () => {
    show({
      importError: {
        message: 'The check is out of date, or its choices changed. Check again before importing.',
        signIn: false,
      },
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Check again before importing.');
  });

  it('has no Import button in a report of an import that already ran', () => {
    show({ mode: 'imported' });

    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument();
  });
});

describe('ReportView: what the reader may see', () => {
  it('a hidden team’s notes show a number and nothing else', async () => {
    serveNotes({
      mention_unresolved: page([note('mention_unresolved', { identifier: 'ENG-5' })], {
        hidden: 3,
      }),
    });
    show();

    await openGroup(/Mentions that could not be matched/);
    expect(await screen.findByText('ENG-5')).toBeInTheDocument();
    expect(screen.getByText('3 more lines are about teams you cannot see.')).toBeInTheDocument();
  });

  it('says how many teams of the report this reader cannot see, as a number', () => {
    show({ report: reportOf({ teams: [ENG], hiddenTeams: 2 }) });

    expect(
      screen.getByText('2 more teams are not shown: you are not in them.'),
    ).toBeInTheDocument();
  });

  it('shows only a number when every line of a group is hidden', async () => {
    serveNotes({ file_failed: page([], { hidden: 4 }) });
    show();

    expect(await screen.findByText('4 lines are about teams you cannot see.')).toBeInTheDocument();
  });
});

describe('ReportView: texts from Linear are shown as text', () => {
  it('never as Markdown, HTML or a link made from their content', async () => {
    const hostile =
      '<img src=x onerror=alert(1)> [click](javascript:alert(1)) https://evil.example.test/x';
    serveNotes({
      mention_unresolved: page([
        note('mention_unresolved', { identifier: hostile, url: 'https://linear.example.test/x' }),
      ]),
      conflict: page([
        note('conflict', {
          identifier: 'ENG-9',
          data: { field: 'title', source: '**bold** <b>there</b>', here: hostile },
        }),
      ]),
    });
    const { container } = (() => {
      show({
        report: reportOf({
          teams: [ENG],
          people: [
            { externalId: 'u1', name: hostile, how: 'new', active: false, mayJoinPrivate: false },
          ],
          peopleTotal: 1,
        }),
      });
      return { container: document.body };
    })();

    await screen.findAllByText(/click\]\(javascript:alert\(1\)\)/);
    await screen.findByText('**bold** <b>there</b>');
    expect(
      container.querySelectorAll('img, b, strong a, a[href^="javascript"], a[href*="evil"]'),
    ).toHaveLength(0);
    // The address Linear gave is not turned into a link either.
    expect(container.querySelector('a[href="https://linear.example.test/x"]')).toBeNull();
  });
});

describe('ReportView: conflicts and the choice for them', () => {
  it('puts both values side by side, and offers keeping what is here (default) or taking Linear’s', async () => {
    serveNotes({
      conflict: page([
        note('conflict', {
          identifier: 'ENG-9',
          data: { field: 'title', source: 'Their title', here: 'Our title' },
        }),
        note('conflict', {
          identifier: 'ENG-10',
          data: { field: 'priority', source: 1, here: 2 },
        }),
        note('conflict', {
          identifier: 'ENG-11',
          data: { field: 'assigneeId', source: 'm1', here: null },
        }),
        note('conflict', {
          identifier: 'ENG-12',
          data: { field: 'dueDate', source: '2026-12-31', here: '2026-12-24' },
        }),
        note('conflict', {
          identifier: 'ENG-13',
          data: { field: 'labelIds', source: 'x', here: 'y' },
        }),
      ]),
    });
    const props = show({
      report: reportOf({
        teams: [ENG],
        counts: {
          ...emptyCounts(),
          issue: { found: 1, create: 0, update: 0, same: 0, conflict: 1, skipped: 0 },
        },
      }),
    });

    const table = await screen.findByRole('table', { name: 'Fields changed on both sides' });
    const row = within(table).getByRole('row', { name: /ENG-9/ });
    const cells = within(row)
      .getAllByRole('cell')
      .map((c) => c.textContent);
    expect(cells).toEqual(expect.arrayContaining(['ENG-9', 'Title', 'Our title', 'Their title']));
    // The words of the pickers and of the history, not the names of our columns and raw numbers.
    const cellsOf = (id: RegExp) =>
      within(within(table).getByRole('row', { name: id }))
        .getAllByRole('cell')
        .map((c) => c.textContent);
    expect(cellsOf(/ENG-10/)).toEqual(['ENG-10', 'Priority', 'High', 'Urgent']);
    expect(cellsOf(/ENG-11/)).toEqual(['ENG-11', 'Assignee', '–', 'Ada Admin']);
    expect(cellsOf(/ENG-12/)).toEqual(['ENG-12', 'Due date', 'Dec 24, 2026', 'Dec 31, 2026']);
    // A field with no words here stays as it is.
    expect(cellsOf(/ENG-13/)).toEqual(['ENG-13', 'labelIds', 'y', 'x']);
    expect(screen.getByRole('radio', { name: /Keep what is here/ })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: /Take Linear’s/ }));
    expect(props.onConflictsChange).toHaveBeenCalledWith('take_source');
  });
});

describe('ReportView: a cut text says what happened to the rest', () => {
  it('a long text kept as a file says so, a title kept as the first line says so, a name says it was cut', async () => {
    serveNotes({
      value_shortened: page([
        note('value_shortened', {
          identifier: 'ENG-1',
          data: { field: 'description', from: 90000, to: 60000, file: true },
        }),
        note('value_shortened', {
          identifier: 'ENG-2',
          data: { field: 'title', from: 400, to: 255 },
        }),
        note('value_shortened', {
          identifier: 'Big project',
          kind: 'project',
          data: { field: 'name', to: 80 },
        }),
      ]),
    });
    show();

    await openGroup(/Texts and names that were cut/);
    const rows = await screen.findAllByRole('listitem');
    const text = (id: string) => rows.find((row) => row.textContent?.includes(id))?.textContent;
    expect(text('ENG-1')).toContain(
      'The whole text is kept as a file, linked at the end of the text.',
    );
    expect(text('ENG-2')).toContain('The whole title is kept as the first line of the text.');
    expect(text('Big project')).toContain(
      'A name was longer than what is allowed here, so it was cut.',
    );
  });

  it('a team key already used says only to leave the team out: a key never changes here', async () => {
    serveNotes({
      team_key_taken: page([
        note('team_key_taken', { severity: 'blocker', kind: 'team', identifier: 'ENG' }),
      ]),
    });
    show({ report: reportOf({ teams: [ENG], blockers: 1 }) });

    const line = await screen.findByText(/Another team here already uses this key/);
    expect(line).toHaveTextContent('Leave this team out.');
    expect(line.textContent).not.toMatch(/rename/i);
  });
});

describe('ReportView: the notes', () => {
  it('shows ten lines of a group, then ten more at each "Show more", reading the next page only when it needs it', async () => {
    const first = Array.from({ length: 50 }, (_, i) =>
      note('value_shortened', { identifier: `ENG-${i + 1}` }),
    );
    const second = [note('value_shortened', { identifier: 'ENG-51' })];
    serveNotes({
      value_shortened: [page(first, { nextCursor: 'c1' }), page(second)],
    });
    show();

    await openGroup(/Texts and names that were cut/);
    await screen.findByText('ENG-1');
    expect(screen.getByText('ENG-10')).toBeInTheDocument();
    expect(screen.queryByText('ENG-11')).not.toBeInTheDocument();
    for (const last of ['ENG-20', 'ENG-30', 'ENG-40', 'ENG-50']) {
      await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
      expect(await screen.findByText(last)).toBeInTheDocument();
    }
    // Fifty lines are read, fifty are shown: the second page is not read before it is needed.
    expect(api.fetchImportNotes).not.toHaveBeenCalledWith('w1', 'r1', {
      code: 'value_shortened',
      cursor: 'c1',
    });
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));

    expect(await screen.findByText('ENG-51')).toBeInTheDocument();
    expect(api.fetchImportNotes).toHaveBeenCalledWith('w1', 'r1', {
      code: 'value_shortened',
      cursor: 'c1',
    });
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });

  it('says a thing deleted here stays deleted', async () => {
    serveNotes({
      deleted_here: page([note('deleted_here', { severity: 'info', identifier: 'ENG-7' })]),
    });
    show();

    await openGroup(/^Deleted here/);
    expect(
      await screen.findByText(/Deleted here after the last import: it stays deleted\./),
    ).toBeInTheDocument();
  });

  it('points a note about a file to its object by type and id, and never gives it a team or an address', async () => {
    serveNotes({
      file_failed: page([
        note('file_failed', {
          kind: 'project',
          teamExternalId: null,
          identifier: null,
          data: {
            ownerType: 'project',
            ownerId: '99999999-9999-4999-8999-999999999999',
            fileId: 'f1',
            code: 'http',
          },
        }),
      ]),
    });
    show({ mode: 'imported', run: run({ kind: 'import' }) });

    await openGroup(/Files that could not be copied/);
    const link = await screen.findByRole('link', { name: 'Open the project' });
    expect(link).toHaveAttribute('href', '/projects/99999999-9999-4999-8999-999999999999');
  });

  it('while it is only a check there is nothing to open yet', async () => {
    serveNotes({
      file_failed: page([
        note('file_failed', {
          kind: 'project',
          teamExternalId: null,
          identifier: null,
          data: { ownerType: 'project', ownerId: '99999999-9999-4999-8999-999999999999' },
        }),
      ]),
    });
    show();

    await openGroup(/Files that could not be copied/);
    expect(await screen.findByText(/A file could not be copied/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open the project' })).not.toBeInTheDocument();
  });

  it('reads nothing for a closed group until it is opened, and once', async () => {
    serveNotes({
      mention_unresolved: page([note('mention_unresolved', { identifier: 'ENG-5' })]),
      private_initiative_skipped: page([
        note('private_initiative_skipped', { kind: 'initiative' }),
      ]),
    });
    show();

    // Closed: its title and its number of lines, and no request for them.
    const summary = await screen.findByText(/Mentions that could not be matched/, {
      selector: 'summary',
    });
    expect(summary).toHaveTextContent('1 line');
    expect(api.fetchImportNotes).not.toHaveBeenCalled();
    await userEvent.click(summary);
    expect(await screen.findByText('ENG-5')).toBeInTheDocument();
    await userEvent.click(summary);
    await userEvent.click(summary);
    expect(api.fetchImportNotes).toHaveBeenCalledTimes(1);
    expect(api.fetchImportNotes).toHaveBeenCalledWith('w1', 'r1', { code: 'mention_unresolved' });
    expect(screen.queryByRole('heading', { name: /Needs a look/ })).toBeInTheDocument();
  });

  it('shows no group, no heading, for a code with no line', async () => {
    show();

    expect(screen.queryByRole('heading', { name: /Needs a look/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /What is not imported/ })).not.toBeInTheDocument();
    expect(api.fetchImportNotes).not.toHaveBeenCalled();
  });

  it('reads at once only what blocks the import and the fields changed on both sides', async () => {
    serveNotes({
      team_key_taken: page([note('team_key_taken', { severity: 'blocker', kind: 'team' })]),
      conflict: page([note('conflict', { data: { field: 'title', source: 'a', here: 'b' } })]),
      value_shortened: page([note('value_shortened')]),
      deleted_here: page([note('deleted_here', { severity: 'info' })]),
    });
    show({ report: reportOf({ teams: [ENG], blockers: 1 }) });

    await screen.findByText(/Another team here already uses this key/);
    await screen.findByRole('table', { name: 'Fields changed on both sides' });
    const codes = api.fetchImportNotes.mock.calls.map((call) => call[2]?.code).sort();
    expect(codes).toEqual(['conflict', 'team_key_taken']);
  });

  it('says in one line, above the button, how many problems and how many lines to look at', async () => {
    serveNotes({
      team_key_taken: page([note('team_key_taken', { severity: 'blocker', kind: 'team' })]),
      mention_unresolved: page([note('mention_unresolved'), note('mention_unresolved')], {
        hidden: 1,
      }),
      conflict: page([note('conflict', { data: { field: 'title', source: 'a', here: 'b' } })]),
      deleted_here: page([note('deleted_here', { severity: 'info' })]),
    });
    show({ report: reportOf({ teams: [ENG], blockers: 1 }) });

    // Lines to look at: what needs a look and the fields changed on both sides (hidden lines count), not the lines of information.
    expect(screen.getByTestId('import-summary')).toHaveTextContent(
      '1 problem to fix first. 4 lines to look at.',
    );
    const summary = screen.getByTestId('import-summary');
    const button = importButton();
    expect(summary.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says "no problems" in the same line when nothing blocks', () => {
    show();

    expect(screen.getByTestId('import-summary')).toHaveTextContent(
      '0 problems to fix first. 0 lines to look at.',
    );
  });

  it('in Italian, with the plurals of Italian', () => {
    show({ report: reportOf({ teams: [ENG], blockers: 1 }) }, 'it');

    expect(screen.getByTestId('import-summary')).toHaveTextContent(
      '1 problema da risolvere prima. 0 righe da controllare.',
    );
  });
});

describe('ReportView: people', () => {
  const people = [
    {
      externalId: 'u1',
      name: 'Mia Match',
      how: 'email' as const,
      active: true,
      mayJoinPrivate: true,
    },
    {
      externalId: 'u2',
      name: 'Nora New',
      how: 'new' as const,
      active: false,
      mayJoinPrivate: false,
    },
    {
      externalId: 'u3',
      name: 'Sam Suspended',
      how: 'ref' as const,
      active: false,
      mayJoinPrivate: false,
    },
    {
      externalId: 'u4',
      name: 'Ada Typed',
      how: 'override' as const,
      active: false,
      mayJoinPrivate: false,
    },
  ];

  it('tells matched, to invite and cannot-sign-in apart', () => {
    show({ report: reportOf({ teams: [ENG], people, peopleTotal: 4 }) });

    const table = screen.getByRole('table', { name: 'People' });
    const rowOf = (name: string) => within(table).getByRole('row', { name: new RegExp(name) });
    expect(rowOf('Mia Match')).toHaveTextContent('Matched by email');
    expect(rowOf('Nora New')).toHaveTextContent('To invite');
    // How a person was matched is always said; that they cannot sign in (yet) is said next to it, not instead of it.
    expect(rowOf('Sam Suspended')).toHaveTextContent('Matched');
    expect(rowOf('Sam Suspended')).toHaveTextContent('Cannot sign in yet');
    expect(rowOf('Mia Match')).not.toHaveTextContent('Cannot sign in yet');
    expect(rowOf('Ada Typed')).toHaveTextContent('Matched by an address you typed');
    expect(rowOf('Ada Typed')).toHaveTextContent('Cannot sign in yet');
  });

  it('lets the address of an unmatched person be typed, and keeps it for the next check without starting one', async () => {
    const props = show({ report: reportOf({ teams: [ENG], people, peopleTotal: 4 }) });

    await userEvent.type(
      screen.getByRole('textbox', { name: 'Address here for Nora New' }),
      'nora@example.test',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Use this address' }));

    expect(props.onPendingChange).toHaveBeenCalledWith({
      addresses: { u2: 'nora@example.test' },
      privateTeams: [],
    });
    expect(props.onRecheck).not.toHaveBeenCalled();
  });

  it('refuses an address that is not one, and keeps nothing', async () => {
    const props = show({ report: reportOf({ teams: [ENG], people, peopleTotal: 4 }) });

    await userEvent.type(
      screen.getByRole('textbox', { name: 'Address here for Nora New' }),
      'nora',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Use this address' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('This is not an email address.');
    expect(props.onPendingChange).not.toHaveBeenCalled();
  });

  it('shows the address that is waiting for the next check, and takes it back', async () => {
    const props = show({
      report: reportOf({ teams: [ENG], people, peopleTotal: 4 }),
      pending: { addresses: { u2: 'nora@example.test' }, privateTeams: [] },
    });

    const row = screen.getByRole('row', { name: /Nora New/ });
    expect(row).toHaveTextContent('Will use nora@example.test');
    expect(within(row).queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    expect(props.onPendingChange).toHaveBeenCalledWith(NO_PENDING);
  });

  it('says when the list is shorter than the people there are', () => {
    show({ report: reportOf({ teams: [ENG], people, peopleTotal: 5000 }) });

    expect(screen.getByText('Showing 4 of 5,000 people.')).toBeInTheDocument();
  });
});

describe('ReportView: changes wait for one new check', () => {
  const two: Pending = { addresses: { u2: 'nora@example.test' }, privateTeams: ['tx1'] };

  it('shows no bar and leaves Import alone while there is nothing to check again', () => {
    show();

    expect(screen.queryByRole('button', { name: /Check again with/ })).not.toBeInTheDocument();
    expect(importButton()).toBeEnabled();
  });

  it('offers one button with the number of changes, and it starts one check', async () => {
    const props = show({ pending: two });

    await userEvent.click(screen.getByRole('button', { name: 'Check again with 2 changes' }));

    expect(props.onRecheck).toHaveBeenCalledTimes(1);
  });

  it('says "1 change" for one', () => {
    show({ pending: { addresses: {}, privateTeams: ['tx1'] } });

    expect(screen.getByRole('button', { name: 'Check again with 1 change' })).toBeInTheDocument();
  });

  it('keeps Import off while changes wait, and says why', async () => {
    show({ pending: two, confirmed: true });

    expect(importButton()).toBeDisabled();
    expect(
      screen.getByText('You have changes that are not checked yet. Check again first.'),
    ).toBeInTheDocument();
  });

  it('the button is in a bar that stays in view, and says what it does in Italian', () => {
    show({ pending: two }, 'it');

    const button = screen.getByRole('button', { name: 'Verifica di nuovo con 2 modifiche' });
    expect(button.closest('.import-pending')).not.toBeNull();
  });
});

describe('ReportView: who will see what', () => {
  it('names the extra people with the reason, in a warning, and offers private-here for the next check', async () => {
    const props = show({
      report: reportOf({ teams: [ENG, OPS], blockers: 1, exposure: [exposure('tx1')] }),
    });

    const table = screen.getByRole('table', { name: 'Who will see what' });
    const row = within(table).getByRole('row', { name: /Engineering/ });
    expect(row).toHaveTextContent('3 people will see it');
    expect(row).toHaveTextContent('Una Rossi');
    expect(row).toHaveTextContent('has no Linear account');
    expect(row).toHaveTextContent('Guido Verdi');
    expect(row).toHaveTextContent('cannot see it in Linear');
    await userEvent.click(within(row).getByRole('button', { name: 'Make private here' }));
    expect(props.onPendingChange).toHaveBeenCalledWith({
      addresses: {},
      privateTeams: ['tx1'],
    });
    expect(props.onRecheck).not.toHaveBeenCalled();
  });

  it('a team waiting to be made private says so and can be taken back', async () => {
    const props = show({
      report: reportOf({ teams: [ENG, OPS], blockers: 1, exposure: [exposure('tx1')] }),
      pending: { addresses: {}, privateTeams: ['tx1'] },
    });

    const row = within(screen.getByRole('table', { name: 'Who will see what' })).getByRole('row', {
      name: /Engineering/,
    });
    expect(row).toHaveTextContent('Will be private here after the next check');
    await userEvent.click(within(row).getByRole('button', { name: 'Undo' }));
    expect(props.onPendingChange).toHaveBeenCalledWith(NO_PENDING);
  });

  it('a team with nobody extra needs no tick', () => {
    show({ report: reportOf({ teams: [ENG] }) });

    expect(
      screen.queryByRole('checkbox', { name: /I have read who will see what/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText('Nobody will see a team here who does not see it in Linear.'),
    ).toBeInTheDocument();
  });
});

describe('ReportView: the file', () => {
  it('downloads the report as a file made in the browser from the same answers, notes included', async () => {
    serveNotes({
      mention_unresolved: [
        page([note('mention_unresolved', { identifier: 'ENG-5' })], { nextCursor: 'c9' }),
        page([note('mention_unresolved', { identifier: 'ENG-6' })]),
      ],
    });
    let blob: Blob | null = null;
    const create = vi.fn((made: Blob) => {
      blob = made;
      return 'blob:report';
    });
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    show();

    await userEvent.click(screen.getByRole('button', { name: 'Download report' }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const made = JSON.parse(await (blob as unknown as Blob).text());
    expect(made.report.counts.issue).toBeDefined();
    expect(JSON.stringify(made.notes)).toContain('ENG-6');
    expect(click).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:report');
    click.mockRestore();
  });
});

describe('ReportView in Italian', () => {
  it('names the workspace in the question too', async () => {
    show({ report: reportOf({ teams: [ENG] }) }, 'it');

    await userEvent.click(screen.getByRole('button', { name: 'Importa' }));

    expect(
      await screen.findByRole('dialog', { name: 'Importare questi team in Acme Foods?' }),
    ).toHaveTextContent('scrive in Acme Foods');
  });

  it('speaks Italian', async () => {
    show(
      { report: reportOf({ teams: [ENG], blockers: 1, exposure: [exposure()] }), confirmed: true },
      'it',
    );

    expect(await screen.findByRole('heading', { name: 'Chi vedrà cosa' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Importa' })).toBeInTheDocument();
  });
});

// What belongs to no team is not in the table of who will see what: a line under the table says it.
describe('what has no team', () => {
  const WORDS = {
    en: {
      title: 'Initiatives and documents with no team',
      text: 'They are not in the table above. Public initiatives are seen by every member of this workspace except guests. Documents of the workspace are seen by whoever sees the team you picked for them.',
      section: 'Who will see what',
    },
    it: {
      title: 'Iniziative e documenti senza team',
      text: 'Non sono nella tabella qui sopra. Le iniziative pubbliche le vedono tutti i membri di questo workspace, tranne gli ospiti. I documenti del workspace li vede chi vede il team che hai scelto per loro.',
      section: 'Chi vedrà cosa',
    },
  } as const;
  const said: ImportNoteCount[] = [{ code: 'no_team_visibility', visible: 1, hidden: 0 }];

  it.each(['en', 'it'] as const)(
    'says it under the table, in %s, before the confirmation',
    (locale) => {
      serveNotes({});
      const given = reportOf({ teams: [ENG, OPS], exposure: [exposure()], noteCounts: said });
      served = said;
      show({ report: given }, locale);

      const section = screen.getByRole('region', { name: WORDS[locale].section });
      const title = within(section).getByRole('heading', { name: WORDS[locale].title });
      const text = within(section).getByText(WORDS[locale].text);
      const after = (a: Element, b: Element) =>
        Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      expect(after(within(section).getByRole('table'), title)).toBe(true);
      expect(after(text, within(section).getByRole('checkbox', { name: /./ }))).toBe(true);
      // Once on the page: not again among the lines to look at.
      expect(screen.getAllByText(WORDS[locale].title)).toHaveLength(1);
    },
  );

  it('says nothing of it when the report has no such line', () => {
    serveNotes({});
    show({ report: reportOf({ teams: [ENG, OPS] }) });
    expect(screen.queryByText(WORDS.en.title)).toBeNull();
    expect(screen.queryByText(WORDS.en.text)).toBeNull();
  });
});
