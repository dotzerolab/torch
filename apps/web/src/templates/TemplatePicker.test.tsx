// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TemplateDto } from '@torch/shared/templates';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { TemplatePicker } from './TemplatePicker.tsx';

const template = (id: string, name: string): TemplateDto => ({
  id,
  teamId: 't1',
  name,
  fields: {},
  createdAt: '2026-12-02T09:00:00Z',
  updatedAt: '2026-12-02T09:00:00Z',
});

function setup(props: Partial<Parameters<typeof TemplatePicker>[0]> = {}) {
  const onPick = vi.fn();
  render(
    <LocaleProvider locale="en">
      <TemplatePicker
        templates={[template('a', 'Bug report'), template('b', 'Feature')]}
        selectedId={null}
        dropped={false}
        onPick={onPick}
        {...props}
      />
    </LocaleProvider>,
  );
  return { onPick, user: userEvent.setup() };
}

describe('TemplatePicker', () => {
  it('shows nothing when the team has no templates', () => {
    setup({ templates: [] });

    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('offers "No template" and each template by name', async () => {
    const { user } = setup();

    await user.click(screen.getByRole('combobox', { name: 'Template' }));

    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No template',
      'Bug report',
      'Feature',
    ]);
  });

  it('says "No template" until one is chosen, and names the chosen one', () => {
    setup({ selectedId: 'b' });

    expect(screen.getByRole('combobox', { name: 'Template' })).toHaveTextContent('Feature');
  });

  it('reports the template that is chosen, and null for "No template"', async () => {
    const { user, onPick } = setup({ selectedId: 'a' });

    await user.click(screen.getByRole('combobox', { name: 'Template' }));
    await user.click(screen.getByRole('option', { name: 'Feature' }));
    expect(onPick).toHaveBeenLastCalledWith('b');

    await user.click(screen.getByRole('combobox', { name: 'Template' }));
    await user.click(screen.getByRole('option', { name: 'No template' }));
    expect(onPick).toHaveBeenLastCalledWith(null);
  });

  it('says part of the template is no longer available, when it is not', () => {
    setup({ selectedId: 'a', dropped: true });

    expect(screen.getByRole('status')).toHaveTextContent(
      'Some of this template is no longer available.',
    );
  });

  it('says nothing when everything of the template was used', () => {
    setup({ selectedId: 'a', dropped: false });

    expect(screen.queryByRole('status')).toBeNull();
  });
});
