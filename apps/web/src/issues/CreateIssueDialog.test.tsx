// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { CreateIssueDialog } from './CreateIssueDialog.tsx';
import type { CreateDefaults } from './create-store.ts';
import { makeData } from './testing.ts';

const TEAM = { id: 't', workspaceId: 'w', key: 'ENG', name: 'Engineering' };

function setup(initial: CreateDefaults = {}, parentIdentifier?: string) {
  const onCreate = vi.fn();
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(
    <LocaleProvider locale="en">
      <CreateIssueDialog
        team={TEAM}
        data={makeData()}
        meId="me"
        today="2026-12-02"
        initial={initial}
        parentIdentifier={parentIdentifier}
        onCreate={onCreate}
        onClose={onClose}
      />
    </LocaleProvider>,
  );
  const title = () => screen.getByRole('textbox', { name: 'Title' });
  return { user, onCreate, onClose, title };
}

describe('CreateIssueDialog', () => {
  it('is named after the team and starts on the title', () => {
    const { title } = setup();

    expect(screen.getByRole('dialog', { name: 'New issue in Engineering' })).toBeInTheDocument();
    expect(title()).toHaveFocus();
  });

  it('an empty title blocks the create and says why', async () => {
    const { user, onCreate, title } = setup();

    await user.click(screen.getByRole('button', { name: 'Create issue' }));

    expect(onCreate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Give the issue a title.');
    expect(title()).toHaveAttribute('aria-invalid', 'true');
  });

  it('a title of only spaces is empty', async () => {
    const { user, onCreate, title } = setup();

    await user.type(title(), '   ');
    await user.click(screen.getByRole('button', { name: 'Create issue' }));

    expect(onCreate).not.toHaveBeenCalled();
  });

  it('a title over 255 characters blocks the create', async () => {
    const { user, onCreate, title } = setup({ title: 'x'.repeat(256) });

    expect(title()).toHaveValue('x'.repeat(256));
    await user.click(screen.getByRole('button', { name: 'Create issue' }));

    expect(onCreate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('at most 255 characters');
  });

  it('creates with what was typed, closes, and sends only what was set', async () => {
    const { user, onCreate, onClose, title } = setup();

    await user.type(title(), '  Fix login  ');
    await user.type(screen.getByRole('textbox', { name: 'Description' }), 'Steps to repeat');
    await user.click(screen.getByRole('button', { name: 'Create issue' }));

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith({
      teamId: 't',
      title: 'Fix login',
      description: 'Steps to repeat',
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('Mod+Enter creates from the description; Enter in the title creates too', async () => {
    const { user, onCreate, title } = setup();

    await user.type(title(), 'By keyboard{Enter}');

    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ title: 'By keyboard' }));
  });

  it('Mod+Enter in the description creates', async () => {
    const { user, onCreate, title } = setup();

    await user.type(title(), 'From the text');
    await user.type(
      screen.getByRole('textbox', { name: 'Description' }),
      'Body{Control>}{Enter}{/Control}',
    );

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'From the text', description: 'Body' }),
    );
  });

  it('picks the properties through the same pickers as the issue panel', async () => {
    const { user, onCreate, title } = setup();

    await user.type(title(), 'With properties');
    await user.click(screen.getByRole('button', { name: /Priority/ }));
    await user.click(within(screen.getByRole('listbox', { name: 'Priority' })).getByText('High'));
    await user.click(screen.getByRole('button', { name: /State/ }));
    await user.click(
      within(screen.getByRole('listbox', { name: 'State' })).getByText('In Progress'),
    );
    await user.click(screen.getByRole('button', { name: 'Create issue' }));

    expect(onCreate).toHaveBeenCalledWith({
      teamId: 't',
      title: 'With properties',
      priority: 2,
      stateId: 's2',
    });
  });

  it('starts from the group it was opened in (a state, an assignee)', async () => {
    const { user, onCreate, title } = setup({ stateId: 's3', assigneeId: 'm2', priority: 1 });

    expect(screen.getByRole('button', { name: /State/ })).toHaveTextContent('Done');
    await user.type(title(), 'In a column{Enter}');

    expect(onCreate).toHaveBeenCalledWith({
      teamId: 't',
      title: 'In a column',
      stateId: 's3',
      assigneeId: 'm2',
      priority: 1,
    });
  });

  it('Create more keeps the dialog open with the properties and an empty title', async () => {
    const { user, onCreate, onClose, title } = setup({ stateId: 's2' });

    await user.click(screen.getByRole('checkbox', { name: 'Create more' }));
    await user.type(title(), 'First{Enter}');
    expect(onClose).not.toHaveBeenCalled();
    expect(title()).toHaveValue('');
    expect(title()).toHaveFocus();
    await user.type(title(), 'Second{Enter}');

    expect(onCreate).toHaveBeenNthCalledWith(1, { teamId: 't', title: 'First', stateId: 's2' });
    expect(onCreate).toHaveBeenNthCalledWith(2, { teamId: 't', title: 'Second', stateId: 's2' });
  });

  it('a sub-issue names its parent and sends parentId', async () => {
    const { user, onCreate, title } = setup({ parentId: 'p1' }, 'ENG-12');

    expect(screen.getByText('Sub-issue of ENG-12')).toBeInTheDocument();
    await user.type(title(), 'Child{Enter}');

    expect(onCreate).toHaveBeenCalledWith({ teamId: 't', title: 'Child', parentId: 'p1' });
  });

  it('reopened from a refused create it holds the draft again', () => {
    setup({ title: 'Refused one', description: 'Text', priority: 3, labelIds: ['l1'] });

    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Refused one');
    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveValue('Text');
    expect(screen.getByRole('button', { name: /Labels/ })).toHaveTextContent('Bug');
  });
});
