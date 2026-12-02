// @vitest-environment jsdom
// Does `cmdk` behave under React 19 inside our Dialog? The palette is built on it only if every line here holds.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Command } from 'cmdk';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../design/components/Dialog.tsx';
import { LocaleProvider } from '../design/locale.tsx';

afterEach(() => vi.restoreAllMocks());

function Harness({
  onSelect,
  onOpenChange,
}: {
  onSelect: (value: string) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <LocaleProvider locale="en">
      <Dialog
        open={open}
        onOpenChange={(next) => {
          onOpenChange?.(next);
          setOpen(next);
        }}
        title="Palette"
      >
        <Command shouldFilter={false} label="Palette">
          <Command.Input placeholder="Type" />
          <Command.List>
            {['alpha', 'beta', 'gamma'].map((name) => (
              <Command.Item key={name} value={name} onSelect={() => onSelect(name)}>
                {name}
              </Command.Item>
            ))}
          </Command.List>
        </Command>
      </Dialog>
    </LocaleProvider>
  );
}

const selected = () =>
  screen.getAllByRole('option').find((option) => option.getAttribute('aria-selected') === 'true');

describe('cmdk under React 19 in our Dialog', () => {
  it('renders without a console error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<Harness onSelect={() => {}} />);

    expect(await screen.findByRole('combobox')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(errors).not.toHaveBeenCalled();
  });

  it('moves the selection with ArrowDown and ArrowUp', async () => {
    const user = userEvent.setup();
    render(<Harness onSelect={() => {}} />);
    await user.click(await screen.findByRole('combobox'));

    expect(selected()).toHaveTextContent('alpha');
    await user.keyboard('{ArrowDown}');
    expect(selected()).toHaveTextContent('beta');
    await user.keyboard('{ArrowDown}');
    expect(selected()).toHaveTextContent('gamma');
    await user.keyboard('{ArrowUp}');
    expect(selected()).toHaveTextContent('beta');
  });

  it('calls onSelect of the selected item on Enter', async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<Harness onSelect={onSelect} />);
    await user.click(await screen.findByRole('combobox'));

    await user.keyboard('{ArrowDown}{Enter}');

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('beta');
  });

  it('lets Escape reach the dialog', async () => {
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onSelect={() => {}} onOpenChange={onOpenChange} />);
    await user.click(await screen.findByRole('combobox'));

    await user.keyboard('{Escape}');

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('leaves no listener behind once it unmounts', async () => {
    const added: [string, unknown][] = [];
    const removed: [string, unknown][] = [];
    for (const target of [document, window] as const) {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
        added.push([type, listener]);
        add(type, listener, options);
      });
      vi.spyOn(target, 'removeEventListener').mockImplementation((type, listener, options) => {
        removed.push([type, listener]);
        remove(type, listener, options);
      });
    }

    const view = render(<Harness onSelect={() => {}} />);
    await screen.findByRole('combobox');
    view.unmount();

    for (const [type, listener] of added) {
      expect(
        removed.some(
          ([removedType, removedListener]) => removedType === type && removedListener === listener,
        ),
        `a "${type}" listener was added and never removed`,
      ).toBe(true);
    }
  });
});
