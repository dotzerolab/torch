// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { SaveViewDialog } from './SaveViewDialog.tsx';

function setup(
  role: 'owner' | 'admin' | 'member' | 'guest',
  onSave = vi.fn().mockResolvedValue(undefined),
) {
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(
    <LocaleProvider locale="en">
      <SaveViewDialog role={role} initialName="" onSave={onSave} onClose={onClose} />
    </LocaleProvider>,
  );
  return { user, onSave, onClose };
}

describe('SaveViewDialog', () => {
  it('a member can share the view with the team', () => {
    setup('member');

    expect(screen.getByRole('switch', { name: 'Share with the team' })).toBeInTheDocument();
  });

  it('guest has no shared switch', () => {
    setup('guest');

    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('saves under the name given, personal unless the switch is on', async () => {
    const { user, onSave, onClose } = setup('member');

    await user.type(screen.getByRole('textbox', { name: 'Name' }), '  Urgent mine  ');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith('Urgent mine', false);
    expect(onClose).toHaveBeenCalled();
  });

  it('shared when the switch is on', async () => {
    const { user, onSave } = setup('admin');

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Team board');
    await user.click(screen.getByRole('switch', { name: 'Share with the team' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith('Team board', true);
  });

  it('a guest always saves a personal view', async () => {
    const { user, onSave } = setup('guest');

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith('Mine', false);
  });

  it('an empty or too long name blocks the save and says why', async () => {
    const { user, onSave } = setup('member');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Give the view a name.');
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'x'.repeat(81));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByRole('alert')).toHaveTextContent('at most 80 characters');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('a refusal of the server stays in the dialog and keeps what was typed', async () => {
    const onSave = vi.fn().mockRejectedValue(new ApiError(403, 'forbidden', 'No.'));
    const { user, onClose } = setup('member', onSave);

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Shared one');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You are not allowed to make this change.',
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('issues you created');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Shared one');
  });
});
