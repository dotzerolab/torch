// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../design/locale.tsx';
import { type Choice, EMPTY_CHOICE } from './choice.ts';
import { OPS, sourceTeam } from './fixtures.ts';
import { TeamsStep } from './TeamsStep.tsx';

const ENG = sourceTeam();
const RETIRED = sourceTeam({
  id: '33333333-3333-4333-8333-333333333333',
  key: 'OLD',
  name: 'Old things',
  issues: 1,
  retired: true,
});

function Harness({
  onSubmit,
  initial = EMPTY_CHOICE,
  locale = 'en',
  error,
  admin = false,
}: {
  onSubmit: (choice: Choice) => void;
  initial?: Choice;
  locale?: 'en' | 'it';
  error?: { message: string; signIn: boolean } | null;
  admin?: boolean;
}) {
  const [choice, setChoice] = useState(initial);
  return (
    <LocaleProvider locale={locale}>
      <TeamsStep
        teams={[ENG, OPS, RETIRED]}
        choice={choice}
        onChange={setChoice}
        onSubmit={() => onSubmit(choice)}
        onBack={() => {}}
        busy={false}
        error={error ?? null}
        keyOwnerIsAdmin={admin}
      />
    </LocaleProvider>
  );
}

afterEach(cleanup);

const row = (name: RegExp) => screen.getByRole('listitem', { name });

describe('TeamsStep', () => {
  it('lists each team with its key, name, private mark and number of issues', () => {
    render(<Harness onSubmit={vi.fn()} />);

    const eng = row(/Engineering/);
    expect(within(eng).getByText('ENG')).toBeInTheDocument();
    expect(within(eng).getByText('120 issues')).toBeInTheDocument();
    expect(within(eng).queryByText('Private in Linear')).not.toBeInTheDocument();
    const ops = row(/Operations/);
    expect(within(ops).getByText('Private in Linear')).toBeInTheDocument();
    expect(within(ops).getByText('1 issue')).toBeInTheDocument();
    expect(within(row(/Old things/)).getByText('Archived in Linear')).toBeInTheDocument();
  });

  it('says that the private teams the key owner is not in are not in the list', () => {
    render(<Harness onSubmit={vi.fn()} />);

    expect(
      screen.getByText('Private teams that the owner of this key is not in are not in this list.'),
    ).toBeInTheDocument();
  });

  it('keeps the check button off until a team is chosen', async () => {
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);

    const submit = screen.getByRole('button', { name: 'Check what would come over' });
    expect(submit).toBeDisabled();
    expect(screen.getByText('Choose at least one team.')).toBeInTheDocument();

    await userEvent.click(
      within(row(/Engineering/)).getByRole('checkbox', { name: /Engineering/ }),
    );
    expect(submit).toBeEnabled();
    await userEvent.click(submit);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ teamIds: [ENG.id] }));
  });

  it('offers "Private here" only for a chosen team, and a team private in Linear is private here already', async () => {
    render(<Harness onSubmit={vi.fn()} />);
    const engPrivate = () =>
      within(row(/Engineering/)).getByRole('checkbox', { name: 'Private here' });

    expect(engPrivate()).toBeDisabled();
    await userEvent.click(
      within(row(/Engineering/)).getByRole('checkbox', { name: /Engineering/ }),
    );
    expect(engPrivate()).toBeEnabled();
    expect(engPrivate()).not.toBeChecked();
    await userEvent.click(engPrivate());
    expect(engPrivate()).toBeChecked();

    await userEvent.click(within(row(/Operations/)).getByRole('checkbox', { name: /Operations/ }));
    const opsPrivate = within(row(/Operations/)).getByRole('checkbox', { name: 'Private here' });
    expect(opsPrivate).toBeChecked();
    expect(opsPrivate).toBeDisabled();
  });

  it('offers as the team for the documents of the whole workspace only the chosen ones, and none', async () => {
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    const select = () =>
      screen.getByRole('combobox', { name: "Team for the workspace's documents" });

    expect(select()).toBeDisabled();
    await userEvent.click(
      within(row(/Engineering/)).getByRole('checkbox', { name: /Engineering/ }),
    );
    await userEvent.click(within(row(/Old things/)).getByRole('checkbox', { name: /Old things/ }));
    expect(
      within(select())
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['None: leave them out', 'Engineering (ENG)', 'Old things (OLD)']);
    await userEvent.selectOptions(select(), 'Old things (OLD)');
    await userEvent.click(screen.getByRole('button', { name: 'Check what would come over' }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceDocumentsTeamId: RETIRED.id }),
    );
  });

  it('shows a refusal and says the check only reads', () => {
    render(
      <Harness
        onSubmit={vi.fn()}
        error={{ message: "Linear's limit has been reached.", signIn: false }}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent("Linear's limit has been reached.");
    expect(screen.getByText(/This only reads\. Nothing changes here yet\./)).toBeInTheDocument();
  });

  it('says an an administrator’s key is more than an import needs, only when it is one', () => {
    render(<Harness onSubmit={vi.fn()} admin />);

    expect(
      screen.getByText(/This key belongs to an administrator of Linear\./),
    ).toBeInTheDocument();
    cleanup();
    render(<Harness onSubmit={vi.fn()} />);
    expect(screen.queryByText(/administrator of Linear/)).not.toBeInTheDocument();
  });

  it('speaks Italian, with the plural of issues', () => {
    render(<Harness onSubmit={vi.fn()} locale="it" />);

    expect(within(row(/Engineering/)).getByText('120 issue')).toBeInTheDocument();
    expect(within(row(/Operations/)).getByText('Privato in Linear')).toBeInTheDocument();
    expect(
      screen.getByText(
        'I team privati di cui il proprietario di questa chiave non fa parte non compaiono in questo elenco.',
      ),
    ).toBeInTheDocument();
  });
});
