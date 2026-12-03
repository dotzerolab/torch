// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DEFAULT_DISPLAY, type SavedViewDto } from '@torch/shared/views';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { SavedViewBar } from './SavedViewBar.tsx';

const view: SavedViewDto = {
  id: 'v1',
  teamId: 't1',
  ownerId: 'me',
  name: 'Urgent mine',
  filters: { priority: [1] },
  display: DEFAULT_DISPLAY,
  shared: false,
  createdAt: '2026-12-02T09:00:00Z',
  updatedAt: '2026-12-02T09:00:00Z',
};

function setup(over: Partial<Parameters<typeof SavedViewBar>[0]> = {}) {
  const props = {
    view,
    modified: false,
    canEdit: true,
    canDelete: true,
    onSave: vi.fn().mockResolvedValue(undefined),
    onSaveAsNew: vi.fn(),
    onDelete: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
  const user = userEvent.setup();
  render(
    <LocaleProvider locale="en">
      <SavedViewBar {...props} />
    </LocaleProvider>,
  );
  return { user, props };
}

describe('SavedViewBar', () => {
  it('names the view and offers neither Modified nor Save while it is as saved', () => {
    setup();

    expect(screen.getByRole('heading', { name: 'Urgent mine' })).toBeInTheDocument();
    expect(screen.queryByText('Modified')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save as new' })).not.toBeInTheDocument();
  });

  it('modified view offers Save and Save as new', async () => {
    const { user, props } = setup({ modified: true });

    expect(screen.getByText('Modified')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('button', { name: 'Save as new' }));

    expect(props.onSave).toHaveBeenCalledTimes(1);
    expect(props.onSaveAsNew).toHaveBeenCalledTimes(1);
  });

  it('somebody who cannot change the view offers only Save as new, and no delete', () => {
    setup({ modified: true, canEdit: false, canDelete: false });

    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as new' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete view' })).not.toBeInTheDocument();
  });

  it('says a view is shared', () => {
    setup({ view: { ...view, shared: true } });

    expect(screen.getByText('Shared')).toBeInTheDocument();
  });

  it('asks before it deletes, and deletes only after the answer', async () => {
    const { user, props } = setup();

    await user.click(screen.getByRole('button', { name: 'Delete view' }));
    expect(props.onDelete).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Delete this view?' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(props.onDelete).toHaveBeenCalledTimes(1);
  });

  it('shows what went wrong with a save', async () => {
    const { user } = setup({
      modified: true,
      onSave: vi.fn().mockRejectedValue(new Error('x')),
    });

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('a person who may delete the view but not change it gets Delete and no Save', () => {
    setup({ modified: true, canEdit: false, canDelete: true });

    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete view' })).toBeInTheDocument();
  });

  it('a person who may not delete the view gets no Delete', () => {
    setup({ canEdit: false, canDelete: false });

    expect(screen.queryByRole('button', { name: 'Delete view' })).not.toBeInTheDocument();
  });

  it('a refused save of a view says the person is not allowed, not a rule about issues', async () => {
    const onSave = vi.fn().mockRejectedValue(new ApiError(403, 'forbidden', 'No.'));
    const { user } = setup({ modified: true, onSave });

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You are not allowed to make this change.',
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('issues you created');
  });
});
