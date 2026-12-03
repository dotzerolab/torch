// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TemplateDto } from '@torch/shared/templates';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { CreateIssueDialog } from './CreateIssueDialog.tsx';
import type { CreateDefaults } from './create-store.ts';
import { makeData } from './testing.ts';

vi.mock('../settings/admin-api.ts', () => ({
  adminApi: { mentionCandidates: vi.fn(async () => ({ members: [] })) },
}));
vi.mock('../palette/search-api.ts', () => ({
  fetchSearch: vi.fn(async () => {
    throw new ApiError(0, 'network', 'offline');
  }),
}));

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

describe('CreateIssueDialog: the description is the Markdown editor', () => {
  const description = () => screen.getByRole('textbox', { name: 'Description' });

  afterEach(() => {
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });

  it('opens the slash menu, and what is chosen goes to the create', async () => {
    const { user, onCreate, title } = setup();

    await user.type(title(), 'Plan');
    await user.type(description(), '/che');
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    await user.keyboard('{Enter}step one');
    await user.click(screen.getByRole('button', { name: 'Create issue' }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Plan', description: '- [ ] step one' }),
    );
  });

  it('Escape with the menu open keeps the dialog open, and a second Escape closes it', async () => {
    const { user, onClose } = setup();
    await user.type(description(), '/che');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('Mod+Enter creates the issue even while the menu is open', async () => {
    const { user, onCreate, title } = setup();
    await user.type(title(), 'Quick');
    await user.type(description(), '/che{Control>}{Enter}{/Control}');

    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ title: 'Quick' }));
  });

  it('holds a description of 100,000 characters and edits it', async () => {
    const { user, onCreate, title } = setup({ title: 'Long', description: 'x'.repeat(99_999) });

    expect(description()).toHaveValue('x'.repeat(99_999));
    await user.type(description(), 'y');
    await user.type(description(), 'z');
    await user.click(screen.getByRole('button', { name: 'Create issue' }));

    expect(title()).toBeInTheDocument();
    const sent = onCreate.mock.calls[0]?.[0] as { description: string };
    expect(sent.description).toHaveLength(100_000);
    expect(sent.description.endsWith('xy')).toBe(true);
  });

  it('still types offline, and the # menu says it needs a connection', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const { user } = setup();

    await user.type(description(), 'see #cr');

    expect(await screen.findByText('This menu needs a connection.')).toBeInTheDocument();
    expect(description()).toHaveValue('see #cr');
  });
});

describe('CreateIssueDialog: templates', () => {
  const template = (id: string, name: string, fields: TemplateDto['fields']): TemplateDto => ({
    id,
    teamId: 't',
    name,
    fields,
    createdAt: '2026-12-02T09:00:00Z',
    updatedAt: '2026-12-02T09:00:00Z',
  });
  const TEMPLATES = [
    template('bug', 'Bug report', {
      title: 'Crash on save',
      description: '- [ ] steps',
      priority: 2,
      labelIds: ['l1'],
      assigneeId: 'm2',
      dueInDays: 3,
    }),
    template('stale', 'Stale one', {
      priority: 1,
      stateId: 'gone',
      assigneeId: 'm3',
      labelIds: ['l2'],
    }),
  ];

  function setupWith(
    props: Partial<Parameters<typeof CreateIssueDialog>[0]> = {},
    initial: CreateDefaults = {},
  ) {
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
          onCreate={onCreate}
          onClose={onClose}
          {...props}
        />
      </LocaleProvider>,
    );
    return { user, onCreate, onClose };
  }
  const title = () => screen.getByRole('textbox', { name: 'Title' });
  const description = () => screen.getByRole('textbox', { name: 'Description' });
  const choose = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(screen.getByRole('combobox', { name: 'Template' }));
    await user.click(screen.getByRole('option', { name }));
  };

  it('shows the picker only when the team has templates', () => {
    setupWith({ templates: [] });
    expect(screen.queryByRole('combobox', { name: 'Template' })).toBeNull();
  });

  it('choosing a template fills the title, the description and the properties it holds', async () => {
    const { user, onCreate } = setupWith({ templates: TEMPLATES });

    await choose(user, 'Bug report');

    expect(title()).toHaveValue('Crash on save');
    expect(description()).toHaveValue('- [ ] steps');
    expect(screen.getByRole('button', { name: /Priority/ })).toHaveTextContent('High');
    expect(screen.getByRole('button', { name: /Labels/ })).toHaveTextContent('Bug');
    expect(screen.getByRole('button', { name: /Assignee/ })).toHaveTextContent('Bo Sample');
    expect(screen.getByRole('button', { name: /Due date/ })).toHaveTextContent('5');
    expect(screen.queryByRole('status')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create issue' }));
    expect(onCreate).toHaveBeenCalledWith({
      teamId: 't',
      title: 'Crash on save',
      description: '- [ ] steps',
      priority: 2,
      labelIds: ['l1'],
      assigneeId: 'm2',
      dueDate: '2026-12-05',
    });
  });

  it('keeps a title and a description that were typed already', async () => {
    const { user } = setupWith({ templates: TEMPLATES });
    await user.type(title(), 'My own title');
    await user.type(description(), 'My own text');

    await choose(user, 'Bug report');

    expect(title()).toHaveValue('My own title');
    expect(description()).toHaveValue('My own text');
    expect(screen.getByRole('button', { name: /Priority/ })).toHaveTextContent('High');
  });

  it('a stale template still fills the rest, and says part of it is gone', async () => {
    const { user } = setupWith({ templates: TEMPLATES });

    await choose(user, 'Stale one');

    expect(screen.getByRole('button', { name: /Priority/ })).toHaveTextContent('Urgent');
    expect(screen.getByRole('button', { name: /Assignee/ })).not.toHaveTextContent('Cy Gone');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Some of this template is no longer available.',
    );
  });

  it('"No template" leaves what is in the draft and drops the note', async () => {
    const { user } = setupWith({ templates: TEMPLATES });
    await choose(user, 'Stale one');

    await choose(user, 'No template');

    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: /Priority/ })).toHaveTextContent('Urgent');
  });

  describe('Save as template', () => {
    it('is offered to a person who may manage templates, and to nobody else', () => {
      setupWith({ canManageTemplates: true, onSaveTemplate: vi.fn() });
      expect(screen.getByRole('button', { name: 'Save as template' })).toBeInTheDocument();
    });

    it('is not offered to a member or a guest, even with templates to pick from', () => {
      setupWith({ templates: TEMPLATES, canManageTemplates: false, onSaveTemplate: vi.fn() });
      expect(screen.queryByRole('button', { name: 'Save as template' })).toBeNull();
      expect(screen.getByRole('combobox', { name: 'Template' })).toBeInTheDocument();
    });

    it('asks for a name, then saves what the draft holds with the due date as days', async () => {
      const onSaveTemplate = vi.fn(async () => {});
      const { user, onCreate, onClose } = setupWith({ canManageTemplates: true, onSaveTemplate });
      await user.type(title(), 'Crash on save');
      await user.type(description(), 'Steps');
      await user.click(screen.getByRole('button', { name: /Priority/ }));
      await user.click(screen.getByRole('option', { name: /High/ }));

      await user.click(screen.getByRole('button', { name: 'Save as template' }));
      await user.type(screen.getByRole('textbox', { name: 'Template name' }), 'Bug report{Enter}');

      expect(onSaveTemplate).toHaveBeenCalledWith('Bug report', {
        title: 'Crash on save',
        description: 'Steps',
        priority: 2,
      });
      expect(onCreate).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    });

    it('needs a name', async () => {
      const onSaveTemplate = vi.fn(async () => {});
      const { user } = setupWith({ canManageTemplates: true, onSaveTemplate });

      await user.click(screen.getByRole('button', { name: 'Save as template' }));
      await user.click(screen.getByRole('button', { name: 'Save template' }));

      expect(onSaveTemplate).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent('Give the template a name.');
    });

    it('shows why a save was refused and stays open', async () => {
      const onSaveTemplate = vi.fn(async () => {
        throw new ApiError(422, 'brand_new_code', 'The server says no.');
      });
      const { user, onClose } = setupWith({ canManageTemplates: true, onSaveTemplate });

      await user.click(screen.getByRole('button', { name: 'Save as template' }));
      await user.type(screen.getByRole('textbox', { name: 'Template name' }), 'Bug report{Enter}');

      expect(await screen.findByRole('alert')).toHaveTextContent('The server says no.');
      expect(onClose).not.toHaveBeenCalled();
    });

    it('Enter in the name field saves the template and never creates the issue', async () => {
      const onSaveTemplate = vi.fn(async () => {});
      const { user, onCreate } = setupWith({ canManageTemplates: true, onSaveTemplate });
      await user.type(title(), 'Something');
      await user.click(screen.getByRole('button', { name: 'Save as template' }));

      await user.type(screen.getByRole('textbox', { name: 'Template name' }), 'Name{Enter}');

      expect(onCreate).not.toHaveBeenCalled();
      expect(onSaveTemplate).toHaveBeenCalledTimes(1);
    });
  });

  describe('as the editor of a template', () => {
    it('asks for a name, needs no title, saves the template and never creates an issue', async () => {
      const onSaveTemplate = vi.fn(async () => {});
      const { user, onCreate, onClose } = setupWith(
        { mode: 'template', onSaveTemplate, templateName: 'Bug report' },
        { description: 'Steps', priority: 2 },
      );

      expect(
        screen.getByRole('dialog', { name: 'Edit template in Engineering' }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Create issue' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Save as template' })).toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Template' })).toBeNull();
      expect(screen.queryByRole('checkbox', { name: 'Create more' })).toBeNull();
      expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue('Bug report');
      await user.click(screen.getByRole('button', { name: 'Save template' }));

      expect(onSaveTemplate).toHaveBeenCalledWith('Bug report', {
        description: 'Steps',
        priority: 2,
      });
      expect(onCreate).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    });
  });
});
