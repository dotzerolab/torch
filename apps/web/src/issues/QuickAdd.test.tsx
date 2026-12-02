// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { QuickAdd } from './QuickAdd.tsx';

function setup() {
  const onAdd = vi.fn();
  const user = userEvent.setup();
  render(
    <LocaleProvider locale="en">
      <QuickAdd group="In Progress" onAdd={onAdd} />
    </LocaleProvider>,
  );
  return { user, onAdd };
}

describe('QuickAdd', () => {
  it('shows a "+" named after the group, and no field until it is pressed', () => {
    setup();

    expect(screen.getByRole('button', { name: 'Add an issue to In Progress' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('Enter adds the title and keeps the field for the next one', async () => {
    const { user, onAdd } = setup();

    await user.click(screen.getByRole('button', { name: 'Add an issue to In Progress' }));
    const field = screen.getByRole('textbox', { name: 'Title of the new issue in In Progress' });
    expect(field).toHaveFocus();
    await user.type(field, '  First  {Enter}');
    await user.type(field, 'Second{Enter}');

    expect(onAdd).toHaveBeenNthCalledWith(1, 'First');
    expect(onAdd).toHaveBeenNthCalledWith(2, 'Second');
    expect(field).toHaveValue('');
    expect(field).toHaveFocus();
  });

  it('an empty title adds nothing; Escape closes the field and gives the "+" back', async () => {
    const { user, onAdd } = setup();

    await user.click(screen.getByRole('button', { name: 'Add an issue to In Progress' }));
    await user.type(screen.getByRole('textbox'), '   {Enter}');
    await user.keyboard('{Escape}');

    expect(onAdd).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add an issue to In Progress' })).toHaveFocus();
  });

  it('leaving the field closes it', async () => {
    const { user } = setup();

    await user.click(screen.getByRole('button', { name: 'Add an issue to In Progress' }));
    await user.tab();

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
});
