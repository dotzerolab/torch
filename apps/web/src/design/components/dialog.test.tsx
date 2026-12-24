// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog.tsx';

function Harness({ onChange }: { onChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          onChange?.(next);
          setOpen(next);
        }}
        title="Rename issue"
        description="Pick a new title."
      >
        <input aria-label="Title" />
        <button type="button">Save</button>
      </Dialog>
    </>
  );
}

function Outside({ closeOnOutsideClick }: { closeOnOutsideClick?: boolean }) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="Rename issue"
      {...(closeOnOutsideClick === undefined ? {} : { closeOnOutsideClick })}
    >
      <button type="button">Save</button>
    </Dialog>
  );
}
describe('Dialog outside clicks', () => {
  const clickOutside = () =>
    userEvent
      .setup({ pointerEventsCheck: 0 })
      .click(document.querySelector('.dialog-overlay') as HTMLElement);

  it('closes on a click outside by default', async () => {
    render(<Outside />);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    await clickOutside();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('stays open on a click outside with closeOnOutsideClick false, and Escape still closes it', async () => {
    render(<Outside closeOnOutsideClick={false} />);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    await clickOutside();
    expect(screen.getByRole('dialog')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Dialog', () => {
  it('focuses the first focusable element when it opens', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveFocus());
  });

  it('keeps Tab inside the dialog', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveFocus());
    const seen: (string | null)[] = [];
    for (let i = 0; i < 6; i++) {
      await userEvent.tab();
      seen.push(
        document.activeElement?.getAttribute('aria-label') ??
          document.activeElement?.textContent ??
          null,
      );
    }
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(seen).toContain('Save');
    expect(seen).toContain('Close');
    expect(screen.getByRole('button', { name: 'Open', hidden: true })).not.toHaveFocus();
  });

  it('calls onOpenChange(false) on Escape and gives focus back to the trigger', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole('button', { name: 'Open' });
    await userEvent.click(trigger);
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    expect(onChange).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // Radix hands focus back on the next tick after the content unmounts.
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('is labelled by its title and described by its description', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename issue' });
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy as string)).toHaveTextContent('Rename issue');
    expect(dialog).toHaveAccessibleDescription('Pick a new title.');
  });

  it('closes from its close button', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });
});

/** Two dialogs behind two openers, to see what the focus does when one closes and the next one opens. */
function TwoDialogs() {
  const [first, setFirst] = useState(false);
  const [next, setNext] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setFirst(true)}>
        Open first
      </button>
      <button type="button" onClick={() => setNext(true)}>
        Open second
      </button>
      <Dialog open={first} onOpenChange={setFirst} title="First">
        <input aria-label="First field" />
      </Dialog>
      <Dialog open={next} onOpenChange={setNext} title="Second">
        <input aria-label="Second field" />
      </Dialog>
    </>
  );
}

/** A dialog with a button that opens another one (a confirmation, say) while the first one stays open. */
function NestedDialogs() {
  const [outer, setOuter] = useState(false);
  const [inner, setInner] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOuter(true)}>
        Open outer
      </button>
      <Dialog open={outer} onOpenChange={setOuter} title="Outer">
        <button type="button" onClick={() => setInner(true)}>
          Open inner
        </button>
        <Dialog open={inner} onOpenChange={setInner} title="Inner">
          <input aria-label="Inner field" />
        </Dialog>
      </Dialog>
    </>
  );
}

describe('Dialog focus hand-back', () => {
  // The hand-back is a timer Radix queues when the dialog closes: fake it so a test decides when it runs.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves the focus with a dialog that opened before the hand-back ran', () => {
    render(<TwoDialogs />);
    const opener = screen.getByRole('button', { name: 'Open first' });
    opener.focus();
    const refocus = vi.spyOn(opener, 'focus');
    fireEvent.click(opener);
    expect(screen.getByLabelText('First field')).toHaveFocus();

    // Close the first dialog and open the second one before the timer of the first has run.
    fireEvent.keyDown(screen.getByLabelText('First field'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open second' }));
    const field = screen.getByLabelText('Second field') as HTMLInputElement;
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: 'iss' } });

    act(() => {
      vi.runOnlyPendingTimers();
    });

    expect(refocus).not.toHaveBeenCalled();
    expect(field).toHaveFocus();
    expect(field.value).toBe('iss');
    // Nothing selected: the next key adds to the text instead of replacing it.
    expect(field.selectionStart).toBe(3);
    expect(field.selectionEnd).toBe(3);
  });

  it('hands the focus back to the opener when no other dialog is open', () => {
    render(<TwoDialogs />);
    const opener = screen.getByRole('button', { name: 'Open first' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByLabelText('First field')).toHaveFocus();

    fireEvent.keyDown(screen.getByLabelText('First field'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).not.toHaveFocus();
    act(() => {
      vi.runOnlyPendingTimers();
    });

    expect(opener).toHaveFocus();
  });

  it('hands the focus back to the opener inside the dialog that is still open', () => {
    render(<NestedDialogs />);
    fireEvent.click(screen.getByRole('button', { name: 'Open outer' }));
    const opener = screen.getByRole('button', { name: 'Open inner' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByLabelText('Inner field')).toHaveFocus();

    fireEvent.keyDown(screen.getByLabelText('Inner field'), { key: 'Escape' });
    expect(screen.queryByLabelText('Inner field')).not.toBeInTheDocument();
    act(() => {
      vi.runOnlyPendingTimers();
    });

    expect(screen.getByRole('dialog', { name: 'Outer' })).toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});
