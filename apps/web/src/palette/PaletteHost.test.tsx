// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SearchResultDto } from '@torch/shared/search';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { Dialog } from '../design/components/Dialog.tsx';
import { LocaleProvider } from '../design/locale.tsx';
import { ShortcutHelp } from '../keys/ShortcutHelp.tsx';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { PaletteHost } from './PaletteHost.tsx';
import { paletteStore } from './palette-store.ts';
import { fetchSearch } from './search-api.ts';

vi.mock('./search-api.ts', () => ({ fetchSearch: vi.fn() }));
vi.mock('../sync/shapes.ts', () => ({ useShape: vi.fn(() => ({})) }));
vi.mock('@tanstack/react-db', () => ({ useLiveQuery: () => ({ data: [], isReady: true }) }));
const fetchMock = vi.mocked(fetchSearch);

const workspace = (id: string): SessionWorkspace => ({
  id,
  name: id,
  slug: id,
  memberId: 'me',
  role: 'member',
});
const ENG: SyncedTeam = {
  id: 't1',
  workspace_id: 'w1',
  key: 'ENG',
  name: 'Eng',
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
};
const state = (id: string): ShellState => ({
  workspace: workspace(id),
  teams: [ENG],
  teamsReady: true,
  team: ENG,
});

function Page({ workspaceId = 'w1', withDialog = false }) {
  const [dialog, setDialog] = useState(withDialog);
  return (
    <LocaleProvider locale="en">
      <ShellContext.Provider value={state(workspaceId)}>
        <button type="button">Before</button>
        <Dialog open={dialog} onOpenChange={setDialog} title="Another dialog">
          <p>Inside</p>
        </Dialog>
        <PaletteHost actions={actions} />
        <ShortcutHelp />
      </ShellContext.Provider>
    </LocaleProvider>
  );
}

const actions = { workspaces: [workspace('w1')], toggleSidebar: vi.fn(), selectWorkspace: vi.fn() };

const answer: SearchResultDto = {
  hits: [
    {
      kind: 'issue',
      id: 'i1',
      teamId: 't1',
      identifier: 'ENG-1',
      title: 'First thing',
      priority: 0,
      archived: false,
      state: { name: 'Todo', type: 'unstarted', color: '#aaaaaa' },
      match: 'title',
      snippet: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
};

beforeEach(() => {
  window.history.replaceState({}, '', '/teams/ENG');
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(answer);
});
afterEach(() => paletteStore.close());

const palette = () => screen.queryByRole('combobox');

describe('PaletteHost', () => {
  it('Cmd+K opens the palette with the input focused, Cmd+K again closes it and focus goes back', async () => {
    render(<Page />);
    const before = screen.getByRole('button', { name: 'Before' });
    before.focus();

    fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
    const input = await screen.findByRole('combobox');
    await vi.waitFor(() => expect(input).toHaveFocus());

    fireEvent.keyDown(input, { key: 'k', metaKey: true });
    await vi.waitFor(() => expect(palette()).not.toBeInTheDocument());
    await vi.waitFor(() => expect(before).toHaveFocus());
  });

  it('Ctrl+K opens it too, and Escape closes it with focus back where it was', async () => {
    const user = userEvent.setup();
    render(<Page />);
    const before = screen.getByRole('button', { name: 'Before' });
    before.focus();

    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    await screen.findByRole('combobox');
    await user.keyboard('{Escape}');

    await vi.waitFor(() => expect(palette()).not.toBeInTheDocument());
    await vi.waitFor(() => expect(before).toHaveFocus());
  });

  it('is ignored while another dialog is open', async () => {
    render(<Page withDialog />);
    await screen.findByText('Inside');

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'k', metaKey: true });
    await act(async () => {});

    expect(palette()).not.toBeInTheDocument();
    expect(paletteStore.get()).toBe(false);
  });

  it('forgets what was typed and found once it is closed', async () => {
    const user = userEvent.setup();
    render(<Page />);
    act(() => paletteStore.open());
    await user.type(await screen.findByRole('combobox'), 'fi');
    expect(await screen.findByText('First thing')).toBeInTheDocument();

    act(() => paletteStore.close());
    await vi.waitFor(() => expect(palette()).not.toBeInTheDocument());
    act(() => paletteStore.open());

    expect(await screen.findByRole('combobox')).toHaveValue('');
    expect(screen.queryByText('First thing')).not.toBeInTheDocument();
  });

  it('forgets what was typed and found when the workspace changes', async () => {
    const user = userEvent.setup();
    const view = render(<Page />);
    act(() => paletteStore.open());
    await user.type(await screen.findByRole('combobox'), 'fi');
    expect(await screen.findByText('First thing')).toBeInTheDocument();

    view.rerender(<Page workspaceId="w2" />);

    expect(await screen.findByRole('combobox')).toHaveValue('');
    expect(screen.queryByText('First thing')).not.toBeInTheDocument();
  });

  it('opens no shape request when it opens on Settings', async () => {
    const { useShape } = await import('../sync/shapes.ts');
    window.history.replaceState({}, '', '/settings');
    render(<Page />);

    act(() => paletteStore.open());
    await screen.findByRole('combobox');

    expect(useShape).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a command that opens a dialog opens it after the palette is gone, and that dialog keeps the focus', async () => {
    const user = userEvent.setup();
    render(<Page />);
    act(() => paletteStore.open());

    await user.click(await screen.findByRole('option', { name: /Show keyboard shortcuts/ }));

    const help = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    await vi.waitFor(() => expect(palette()).not.toBeInTheDocument());
    // The focus restore of the palette runs before the command, so it cannot pull the focus out of the dialog.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(help.contains(document.activeElement)).toBe(true);
  });
});
