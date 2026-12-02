// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from '../design/components/Dialog.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { MarkdownEditor } from './MarkdownEditor.tsx';

type HarnessProps = {
  initial?: string;
  maxLength?: number;
  onKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  disabled?: boolean;
  label?: string;
};

function Harness({
  initial = '',
  maxLength = 1000,
  onKeyDown,
  disabled,
  label = 'Description',
}: HarnessProps) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <MarkdownEditor
        value={value}
        onChange={setValue}
        label={label}
        maxLength={maxLength}
        workspaceId="w1"
        teamId="t1"
        {...(onKeyDown ? { onKeyDown } : {})}
        {...(disabled ? { disabled } : {})}
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

const field = () => screen.getByRole('textbox', { name: 'Description' }) as HTMLTextAreaElement;
const menu = () => screen.queryByRole('listbox');
const options = () => within(screen.getByRole('listbox')).getAllByRole('option');
const value = () => screen.getByTestId('value').textContent;

describe('the slash menu', () => {
  it('opens on "/", narrows with what is typed, and Enter inserts the Markdown', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '/');
    expect(options()).toHaveLength(13);
    await user.type(field(), 'che');
    expect(options().map((option) => option.textContent)).toEqual(['Checklist']);
    await user.keyboard('{Enter}');

    expect(value()).toBe('- [ ] ');
    expect(menu()).toBeNull();
    expect(field()).toHaveFocus();
    expect(field().selectionStart).toBe(6);
  });

  it('Tab accepts the highlighted entry too, and the arrow keys move it', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '/h');
    await user.keyboard('{ArrowDown}{Tab}');

    expect(value()).toBe('## ');
  });

  it('does not open for a slash inside a word, a path or a code fence', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), 'and/or https://x.test/p');
    expect(menu()).toBeNull();
    await user.clear(field());
    await user.type(field(), '```{Enter}/');
    expect(menu()).toBeNull();
  });

  it('closes when the trigger is deleted, and when nothing matches', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '/che');
    expect(menu()).not.toBeNull();
    await user.keyboard('{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(menu()).toBeNull();
    await user.type(field(), '/zzz');
    expect(menu()).toBeNull();
  });

  it('leaves Enter alone when no menu is open, so it adds a line', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), 'one{Enter}two');

    expect(value()).toBe('one\ntwo');
  });

  it('puts the caret inside a code block', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '/code{Enter}');

    expect(value()).toBe('```\n\n```');
    expect(field().selectionStart).toBe(4);
  });

  it('accepts an entry that is clicked, and keeps the focus in the field', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), '/quo');

    await user.click(screen.getByRole('option', { name: 'Quote' }));

    expect(value()).toBe('> ');
    expect(field()).toHaveFocus();
  });
});

describe('the keys', () => {
  it('Escape closes the menu, and reopens it only for a new trigger', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), '/che');

    await user.keyboard('{Escape}');
    expect(menu()).toBeNull();
    await user.type(field(), 'c');
    expect(menu()).toBeNull();
    await user.type(field(), ' ');
    await user.type(field(), '{Enter}/');
    expect(menu()).not.toBeNull();
  });

  it('Escape with the menu open keeps a dialog open, and a second one closes it', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onOpenChange} title="Create">
        <Harness />
      </Dialog>,
    );
    await user.type(field(), '/che');

    await user.keyboard('{Escape}');
    expect(menu()).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('Cmd+Enter and Ctrl+Enter reach the host, menu open or not, and accept nothing', async () => {
    const user = userEvent.setup();
    // A host that submits on Cmd or Ctrl+Enter takes the key over: no new line.
    const host = vi.fn((event: React.KeyboardEvent) => {
      if (event.key === 'Enter') event.preventDefault();
    });
    render(<Harness onKeyDown={host} />);
    await user.type(field(), '/che');

    await user.keyboard('{Control>}{Enter}{/Control}');
    await user.keyboard('{Meta>}{Enter}{/Meta}');

    const submits = host.mock.calls.filter(
      ([event]) => event.key === 'Enter' && (event.metaKey || event.ctrlKey),
    );
    expect(submits).toHaveLength(2);
    expect(value()).toBe('/che');
  });

  it('hands every other key to the host', async () => {
    const user = userEvent.setup();
    const host = vi.fn();
    render(<Harness onKeyDown={host} />);

    await user.type(field(), 'a');
    await user.keyboard('{ArrowLeft}');

    expect(host.mock.calls.map(([event]) => event.key)).toEqual(['a', 'ArrowLeft']);
  });

  it('Mod+B wraps the selection in bold and Mod+I in italic', async () => {
    const user = userEvent.setup();
    render(<Harness initial="hello world" />);
    act(() => field().focus());
    field().setSelectionRange(0, 5);

    await user.keyboard('{Control>}b{/Control}');
    expect(value()).toBe('**hello** world');
    expect(field().value.slice(field().selectionStart, field().selectionEnd)).toBe('hello');

    field().setSelectionRange(10, 15);
    await user.keyboard('{Meta>}i{/Meta}');
    expect(value()).toBe('**hello** _world_');
  });

  it('Mod+B with nothing selected puts the caret between the markers', async () => {
    const user = userEvent.setup();
    render(<Harness initial="a" />);
    act(() => field().focus());
    field().setSelectionRange(1, 1);

    await user.keyboard('{Control>}b{/Control}');

    expect(value()).toBe('a****');
    expect(field().selectionStart).toBe(3);
  });
});

describe('composition', () => {
  it('never opens a menu while a composition is going on', () => {
    render(<Harness />);
    const box = field();

    fireEvent.compositionStart(box);
    fireEvent.change(box, { target: { value: '/' } });

    expect(menu()).toBeNull();
  });

  it('never accepts while composing, and goes back to normal afterwards', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), '/che');
    expect(menu()).not.toBeNull();

    fireEvent.compositionStart(field());
    const stopped = fireEvent.keyDown(field(), { key: 'Enter', isComposing: true, keyCode: 229 });
    fireEvent.compositionEnd(field());

    expect(stopped).toBe(true);
    expect(value()).toBe('/che');
    await user.keyboard('{Enter}');
    expect(value()).toBe('- [ ] ');
  });
});

describe('the limit', () => {
  it('does not apply a completion that would go past maxLength', async () => {
    const user = userEvent.setup();
    render(<Harness maxLength={5} />);
    await user.type(field(), '/che');

    await user.keyboard('{Enter}');

    expect(value()).toBe('/che');
  });

  it('sets maxLength on the field', () => {
    render(<Harness maxLength={42} />);

    expect(field()).toHaveAttribute('maxlength', '42');
  });
});

describe('Write and Preview', () => {
  it('Preview shows the rendered text, and Write returns to the field with the caret kept', async () => {
    const user = userEvent.setup();
    render(<Harness initial="# Plan" />);
    field().setSelectionRange(2, 4);

    await user.click(screen.getByRole('tab', { name: 'Preview' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Plan' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'Write' }));

    expect(field()).toHaveFocus();
    expect([field().selectionStart, field().selectionEnd]).toEqual([2, 4]);
  });

  it('says there is nothing to preview for an empty text', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole('tab', { name: 'Preview' }));

    expect(screen.getByText('Nothing to preview.')).toBeInTheDocument();
  });

  it('marks the open tab and closes a menu that was open', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByRole('tab', { name: 'Write' })).toHaveAttribute('aria-selected', 'true');
    await user.type(field(), '/che');

    await user.click(screen.getByRole('tab', { name: 'Preview' }));

    expect(screen.getByRole('tab', { name: 'Preview' })).toHaveAttribute('aria-selected', 'true');
    expect(menu()).toBeNull();
  });
});

describe('roles', () => {
  it('names the menu, and the field points at the highlighted option while it is open', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(field()).not.toHaveAttribute('aria-activedescendant');

    await user.type(field(), '/h');
    const list = screen.getByRole('listbox', { name: 'Suggestions' });
    expect(field()).toHaveAttribute('aria-controls', list.id);
    const [first, second] = options();
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(field()).toHaveAttribute('aria-activedescendant', first?.id);

    await user.keyboard('{ArrowDown}');
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(first).toHaveAttribute('aria-selected', 'false');
    expect(field()).toHaveAttribute('aria-activedescendant', second?.id);

    await user.keyboard('{Escape}');
    expect(field()).not.toHaveAttribute('aria-activedescendant');
  });

  it('wraps from the last entry to the first and back', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), '/he');

    await user.keyboard('{ArrowUp}');
    expect(options()[2]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}');
    expect(options()[0]).toHaveAttribute('aria-selected', 'true');
  });
});

describe('the language', () => {
  it('shows the Italian labels when the locale is it', async () => {
    const user = userEvent.setup();
    render(
      <LocaleProvider locale="it">
        <Harness label="Descrizione" />
      </LocaleProvider>,
    );

    await user.type(screen.getByRole('textbox', { name: 'Descrizione' }), '/citaz');

    expect(screen.getByRole('option', { name: 'Citazione' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Scrivi' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Anteprima' })).toBeInTheDocument();
  });
});

describe('disabled', () => {
  it('cannot be typed in and opens no menu', async () => {
    const user = userEvent.setup();
    render(<Harness disabled initial="x" />);

    await user.type(field(), '/');

    expect(field()).toBeDisabled();
    expect(menu()).toBeNull();
  });
});

function Outer() {
  const [text, setText] = useState('');
  return (
    <>
      <MarkdownEditor
        value={text}
        onChange={setText}
        label="Description"
        maxLength={100}
        workspaceId="w1"
        teamId={null}
      />
      <button type="button" onClick={() => setText('replaced')}>
        replace
      </button>
    </>
  );
}

describe('controlled', () => {
  it('shows a value that changes from outside, and closes a menu that no longer applies', async () => {
    const user = userEvent.setup();
    render(<Outer />);
    await user.type(field(), '/che');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'replace' }));
    });

    expect(field()).toHaveValue('replaced');
    expect(menu()).toBeNull();
  });
});
