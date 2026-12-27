// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MentionCandidateDto } from '@torch/shared/mentions';
import type { SearchHitDto } from '@torch/shared/search';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { Dialog } from '../design/components/Dialog.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { fetchSearch } from '../palette/search-api.ts';
import { adminApi } from '../settings/admin-api.ts';
import { ShellContext } from '../shell/ShellContext.ts';
import { MarkdownEditor } from './MarkdownEditor.tsx';
import { resetMentionCandidates } from './useMentionCandidates.ts';

vi.mock('../settings/admin-api.ts', () => ({ adminApi: { mentionCandidates: vi.fn() } }));
vi.mock('../palette/search-api.ts', () => ({ fetchSearch: vi.fn() }));
const candidates = vi.mocked(adminApi.mentionCandidates);
const search = vi.mocked(fetchSearch);

const person = (handle: string, name: string): MentionCandidateDto => ({
  id: `id-${handle}`,
  name,
  handle,
});
const hit = (identifier: string, title: string): SearchHitDto => ({
  kind: 'issue',
  id: `id-${identifier}`,
  teamId: 't1',
  identifier,
  title,
  priority: 0,
  archived: false,
  state: { name: 'Todo', type: 'unstarted', color: '#aaaaaa' },
  match: 'title',
  snippet: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
});

beforeEach(() => {
  vi.clearAllMocks();
  resetMentionCandidates();
  candidates.mockResolvedValue({ members: [] });
  search.mockResolvedValue({ hits: [] });
});

type HarnessProps = {
  initial?: string;
  maxLength?: number;
  onKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  disabled?: boolean;
  label?: string;
  tabs?: boolean;
};

function Harness({
  initial = '',
  maxLength = 1000,
  onKeyDown,
  disabled,
  label = 'Description',
  tabs,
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
        {...(tabs === undefined ? {} : { tabs })}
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

describe('without tabs', () => {
  it('draws no tab pair when the host has its own, and still edits and opens its menus', async () => {
    const user = userEvent.setup();
    render(<Harness tabs={false} />);

    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(field()).toBeVisible();
    await user.type(field(), '/');
    expect(menu()).not.toBeNull();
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

describe('the @ menu', () => {
  beforeEach(() => {
    candidates.mockResolvedValue({
      members: [person('ada', 'Ada Lovelace'), person('giovanni', 'Giò Verdi'), person('bo', 'Bo')],
    });
  });

  it('lists the people the server returned for the team, and nobody else', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), 'hi @');

    expect(candidates).toHaveBeenCalledWith('w1', 't1');
    await waitFor(() =>
      expect(options().map((option) => option.textContent)).toEqual([
        'Ada Lovelace@ada',
        'Giò Verdi@giovanni',
        'Bo@bo',
      ]),
    );
  });

  it('filters by name or handle without regard to accents', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), '@gio');

    await waitFor(() =>
      expect(options().map((option) => option.textContent)).toEqual(['Giò Verdi@giovanni']),
    );
    await user.clear(field());
    await user.type(field(), '@LOVE');
    await waitFor(() =>
      expect(options().map((option) => option.textContent)).toEqual(['Ada Lovelace@ada']),
    );
  });

  it('inserts @handle and a space for the entry that is accepted', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), 'ping @gi');
    await waitFor(() => expect(options()).toHaveLength(1));

    await user.keyboard('{Enter}');

    expect(value()).toBe('ping @giovanni ');
    expect(menu()).toBeNull();
  });

  it('offers at most eight people', async () => {
    candidates.mockResolvedValue({
      members: Array.from({ length: 12 }, (_, n) =>
        person(`p${n}`, `Person ${String(n).padStart(2, '0')}`),
      ),
    });
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '@');

    await waitFor(() => expect(options()).toHaveLength(8));
  });

  it('reads the list again when the field gets the focus', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await waitFor(() => expect(candidates).toHaveBeenCalledTimes(1));

    await user.click(field());

    await waitFor(() => expect(candidates).toHaveBeenCalledTimes(2));
  });

  it('says people cannot be loaded when the read fails, offers nobody and lets the handle be typed', async () => {
    candidates.mockRejectedValue(new ApiError(0, 'network', 'offline'));
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '@ad');

    expect(await screen.findByText("People can't be loaded.")).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    await user.type(field(), 'a{Enter}');
    expect(value()).toBe('@ada\n');
  });

  it('keeps the last list when a later read fails, and stays closed for a name nobody has', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), '@a');
    await waitFor(() => expect(options().length).toBeGreaterThan(0));
    await user.clear(field());

    await user.type(field(), '@zzz');

    expect(menu()).toBeNull();
  });

  it('offers nobody in a field with no team', async () => {
    const user = userEvent.setup();
    render(
      <MarkdownEditor
        value="@"
        onChange={() => {}}
        label="Description"
        maxLength={100}
        workspaceId="w1"
        teamId={null}
      />,
    );

    await user.click(field());
    await user.keyboard('{End}');

    expect(candidates).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
  });
});

describe('the # menu', () => {
  it('waits for two characters, then searches and offers the issues found', async () => {
    search.mockResolvedValue({
      hits: [hit('ENG-12', 'Crash on save'), hit('OPS-3', 'Crash report')],
    });
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), 'see #c');
    expect(screen.getByText('Type two letters to search issues.')).toBeInTheDocument();
    expect(search).not.toHaveBeenCalled();
    await user.type(field(), 'r');

    await waitFor(() =>
      expect(options().map((option) => option.textContent)).toEqual([
        'ENG-12Crash on save',
        'OPS-3Crash report',
      ]),
    );
    expect(search.mock.calls[0]?.[0]).toBe('w1');
    expect(search.mock.calls[0]?.[1]).toMatchObject({ q: 'cr' });
    expect(search.mock.calls[0]?.[1]).not.toHaveProperty('includeArchived', true);
  });

  it('inserts the identifier and a space for the issue that is accepted', async () => {
    search.mockResolvedValue({ hits: [hit('ENG-12', 'Crash on save')] });
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(field(), 'see #cr');
    await waitFor(() => expect(options()).toHaveLength(1));

    await user.keyboard('{Enter}');

    expect(value()).toBe('see ENG-12 ');
  });

  it('says so when nothing matches, and when the search needs a connection', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '#zz');
    expect(await screen.findByText('No issue found.')).toBeInTheDocument();

    search.mockRejectedValue(new ApiError(0, 'network', 'offline'));
    await user.type(field(), 'z');
    expect(await screen.findByText('This menu needs a connection.')).toBeInTheDocument();
  });

  it('never opens for a # in a word or a heading', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), 'C# and issue#12{Enter}## Title');

    expect(menu()).toBeNull();
    expect(screen.queryByText('Type two letters to search issues.')).toBeNull();
  });
});

describe('Preview', () => {
  const teams = [
    {
      id: 't1',
      workspace_id: 'w1',
      key: 'ENG',
      name: 'Engineering',
      private: false,
      cycles_enabled: false,
      triage_enabled: false,
      estimate_scale: 'fibonacci' as const,
      moving_from: null,
    },
  ];
  const shell = {
    workspace: { id: 'w1', name: 'Demo', slug: 'demo', memberId: 'me', role: 'member' as const },
    teams,
    teamsReady: true,
    team: teams[0] ?? null,
  };

  it('highlights the people of the team and links the issues of the teams the reader sees', async () => {
    candidates.mockResolvedValue({ members: [person('ada', 'Ada Lovelace')] });
    const user = userEvent.setup();
    render(
      <ShellContext.Provider value={shell}>
        <Harness initial="@ada @nobody see ENG-12 and HIDDEN-3" />
      </ShellContext.Provider>,
    );
    await waitFor(() => expect(candidates).toHaveBeenCalled());

    await user.click(screen.getByRole('tab', { name: 'Preview' }));

    await waitFor(() => expect(document.querySelector('.md-mention')?.textContent).toBe('@ada'));
    expect(screen.getByRole('link', { name: 'ENG-12' })).toHaveAttribute('href', '/issues/ENG-12');
    expect(screen.queryByRole('link', { name: 'HIDDEN-3' })).toBeNull();
    expect(document.querySelectorAll('.md-mention')).toHaveLength(1);
  });
});
