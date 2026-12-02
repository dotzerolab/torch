// @vitest-environment jsdom

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type Locale, t as translate } from '@torch/shared/i18n';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../design/locale.tsx';
import { IssuesView } from '../issues/IssuesView.tsx';
import { makeData, makeRow } from '../issues/testing.ts';
import { useViewState } from '../issues/useViewState.ts';
import { PaletteHost } from '../palette/PaletteHost.tsx';
import { paletteStore } from '../palette/palette-store.ts';
import { ShellContext } from '../shell/ShellContext.ts';
import { helpStore } from './help-store.ts';
import { findShortcutConflicts, listShortcuts, registerShortcut } from './keymap.ts';
import { ShortcutHelp } from './ShortcutHelp.tsx';
import { useShortcut } from './useShortcut.ts';

vi.mock('../sync/shapes.ts', () => ({ useShape: vi.fn(() => ({})) }));
vi.mock('@tanstack/react-db', () => ({ useLiveQuery: () => ({ data: [], isReady: true }) }));

const cleanups: (() => void)[] = [];
const register = (...args: Parameters<typeof registerShortcut>) => {
  const stop = registerShortcut(...args);
  cleanups.push(stop);
  return stop;
};
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  helpStore.close();
  paletteStore.close();
});

const noop = () => {};
const labelOf = (key: string) => translate('en', key);
function Help() {
  return (
    <LocaleProvider locale="en">
      <ShortcutHelp />
    </LocaleProvider>
  );
}
function ProbeScreen() {
  useShortcut(
    { id: 'screen.probe', keys: 'z', labelKey: 'shortcuts.issues.rename', scope: 'issues' },
    noop,
  );
  return null;
}

function IssueScreens() {
  const view = useViewState('t');
  return (
    <LocaleProvider locale="en">
      <ShellContext.Provider
        value={{
          workspace: { id: 'w', name: 'W', slug: 'w', memberId: 'me', role: 'member' },
          teams: [],
          teamsReady: true,
          team: null,
        }}
      >
        <IssuesView
          rows={[makeRow(1), makeRow(2)]}
          data={makeData()}
          meId="me"
          today="2026-11-26"
          teamKey="ENG"
          teamName="Engineering"
          view={view}
          error={null}
          initialRect={{ width: 900, height: 600 }}
          onOpen={noop}
          onRename={noop}
          onUpdate={noop}
        />
        <PaletteHost actions={{ workspaces: [], toggleSidebar: noop, selectWorkspace: noop }} />
        <ShortcutHelp />
      </ShellContext.Provider>
    </LocaleProvider>
  );
}

const openHelp = () => act(() => helpStore.open());
const dialog = () => screen.getByRole('dialog', { name: 'Keyboard shortcuts' });

describe('the shortcut help', () => {
  it('groups the shortcuts by scope under headings, global first, in registration order', async () => {
    register(
      { id: 'a.second', keys: 'y', labelKey: 'shortcuts.issues.next', scope: 'issues' },
      noop,
    );
    register({ id: 'g.one', keys: 'mod+/', labelKey: 'shortcuts.toggleSidebar' }, noop);
    register(
      { id: 'a.first', keys: 'x', labelKey: 'shortcuts.issues.prev', scope: 'issues' },
      noop,
    );
    register({ id: 'f.one', keys: 'f', labelKey: 'shortcuts.filter.open', scope: 'filter' }, noop);
    render(<Help />);

    openHelp();

    const headings = within(dialog())
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(['General', 'Filter', 'Issues']);
    const issues = within(dialog()).getByRole('region', { name: 'Issues' });
    expect(
      within(issues)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([expect.stringContaining('Next issue'), expect.stringContaining('Previous issue')]);
  });

  it('names a scope it has no heading for by the scope itself', () => {
    register({ id: 'odd', keys: 'q', labelKey: 'shortcuts.issues.next', scope: 'zzz-odd' }, noop);
    render(<Help />);

    openHelp();

    expect(within(dialog()).getByRole('heading', { name: 'zzz-odd' })).toBeInTheDocument();
  });

  it('narrows by label and by keys, and says so when nothing matches', async () => {
    const user = userEvent.setup();
    register({ id: 'one', keys: 'mod+/', labelKey: 'shortcuts.toggleSidebar' }, noop);
    register({ id: 'two', keys: 'j', labelKey: 'shortcuts.issues.next', scope: 'issues' }, noop);
    register(
      { id: 'three', keys: 'g i', labelKey: 'shortcuts.issues.prev', scope: 'issues' },
      noop,
    );
    render(<Help />);
    openHelp();
    const field = within(dialog()).getByRole('textbox', { name: 'Filter shortcuts' });

    await user.type(field, 'sidebar');
    expect(within(dialog()).getAllByRole('listitem')).toHaveLength(1);
    expect(dialog()).toHaveTextContent('Toggle sidebar');

    await user.clear(field);
    await user.type(field, 'cmd');
    expect(dialog()).toHaveTextContent('Toggle sidebar');
    expect(dialog()).not.toHaveTextContent('Next issue');

    await user.clear(field);
    await user.type(field, 'zzzz');
    expect(within(dialog()).queryAllByRole('listitem')).toHaveLength(0);
    expect(dialog()).toHaveTextContent('No shortcut matches.');
  });

  it('types a ? in the filter field and keeps the list open', async () => {
    const user = userEvent.setup();
    register({ id: 'one', keys: 'j', labelKey: 'shortcuts.issues.next', scope: 'issues' }, noop);
    render(<Help />);
    openHelp();
    const field = within(dialog()).getByRole('textbox', { name: 'Filter shortcuts' });

    await user.type(field, '?');

    expect(field).toHaveValue('?');
    expect(dialog()).toBeInTheDocument();
  });

  it('shows a screen shortcuts when the screen mounts, and drops them when it unmounts', () => {
    const screenView = render(<ProbeScreen />);
    render(<Help />);
    openHelp();
    expect(dialog()).toHaveTextContent('Rename issue');

    screenView.unmount();
    act(() => helpStore.close());
    openHelp();

    expect(dialog()).not.toHaveTextContent('Rename issue');
  });

  it('closes with Escape', async () => {
    const user = userEvent.setup();
    render(<Help />);
    openHelp();

    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('findShortcutConflicts', () => {
  const shortcut = (id: string, keys: string, scope?: string) => ({
    id,
    keys,
    labelKey: 'shortcuts.help',
    ...(scope ? { scope } : {}),
  });

  it('finds two ids on "c" in the global scope', () => {
    const found = findShortcutConflicts([
      shortcut('a', 'c'),
      shortcut('b', 'c'),
      shortcut('other', 'x'),
    ]);

    expect(found).toEqual([{ keys: 'c', ids: ['a', 'b'] }]);
  });

  it('ignores the same keys in different scopes', () => {
    expect(
      findShortcutConflicts([shortcut('a', 'c', 'issues'), shortcut('b', 'c', 'filter')]),
    ).toEqual([]);
    expect(findShortcutConflicts([shortcut('a', 'c'), shortcut('b', 'c', 'issues')])).toEqual([]);
  });

  it('reads the same chord written two ways as one', () => {
    expect(findShortcutConflicts([shortcut('a', 'Esc'), shortcut('b', 'escape')])).toHaveLength(1);
    expect(findShortcutConflicts([shortcut('a', 'mod+K'), shortcut('b', 'mod+k')])).toHaveLength(1);
    expect(findShortcutConflicts([shortcut('a', 'g i'), shortcut('b', 'g o')])).toEqual([]);
  });

  it('warns once per conflict when a shortcut is registered on keys another one holds', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    register({ id: 'warn.first', keys: 'ctrl+9', labelKey: 'shortcuts.help' }, noop);
    register({ id: 'warn.second', keys: 'ctrl+9', labelKey: 'shortcuts.help' }, noop);
    register({ id: 'warn.second', keys: 'ctrl+9', labelKey: 'shortcuts.help' }, noop);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('warn.first');
    warn.mockRestore();
  });
});

describe('the shortcuts of the issue screens', () => {
  beforeAll(() => {
    Object.defineProperty(Element.prototype, 'clientHeight', {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 900 });
  });

  it('are all listed, in a group, with a label that resolves in English and Italian, and none shares keys with another', () => {
    window.history.replaceState({}, '', '/teams/ENG');
    render(<IssueScreens />);

    const registered = listShortcuts();

    expect(registered.length).toBeGreaterThan(12);
    expect(registered.map((shortcut) => shortcut.id)).toEqual(
      expect.arrayContaining(['issues.next', 'filter.open', 'palette.open', 'shortcuts.help']),
    );
    for (const shortcut of registered) {
      for (const locale of ['en', 'it'] as Locale[]) {
        expect(translate(locale, shortcut.labelKey), `${shortcut.id} in ${locale}`).not.toBe(
          shortcut.labelKey,
        );
      }
    }
    expect(findShortcutConflicts(registered)).toEqual([]);
  });

  it('show Cmd+K as the palette entry', () => {
    render(<IssueScreens />);

    act(() => helpStore.open());

    const entry = within(dialog()).getByText(labelOf('shortcuts.palette.open')).closest('li');
    expect(entry?.textContent).toMatch(/(Cmd|Ctrl)K/);
  });

  it('are not triggered by keys typed in the filter field of the help', async () => {
    render(<IssueScreens />);
    act(() => helpStore.open());
    const field = within(dialog()).getByRole('textbox', { name: 'Filter shortcuts' });

    fireEvent.keyDown(field, { key: 'j' });
    fireEvent.keyDown(field, { key: '?', shiftKey: true });

    expect(dialog()).toBeInTheDocument();
  });
});

describe('every label of a shortcut in the source', () => {
  const root = join(process.cwd(), 'apps/web/src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });

  it('resolves in English and Italian', () => {
    const keys = new Set<string>();
    for (const file of files(root)) {
      for (const match of readFileSync(file, 'utf8').matchAll(/labelKey: '(shortcuts\.[\w.]+)'/g)) {
        keys.add(match[1] as string);
      }
    }

    expect(keys.size).toBeGreaterThan(15);
    for (const key of keys) {
      expect(translate('en', key), `${key} in en`).not.toBe(key);
      expect(translate('it', key), `${key} in it`).not.toBe(key);
    }
  });
});
