// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SearchHitDto, SearchResultDto } from '@torch/shared/search';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { LocaleProvider } from '../design/locale.tsx';
import { makeRow } from '../issues/testing.ts';
import { helpStore } from '../keys/help-store.ts';
import { ShellContext, type ShellState } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { Palette, type PaletteActions } from './Palette.tsx';
import { fetchSearch } from './search-api.ts';

vi.mock('./search-api.ts', () => ({ fetchSearch: vi.fn() }));
const mocks = vi.hoisted(() => ({ useShape: vi.fn(() => ({})), rows: [] as unknown[] }));
vi.mock('../sync/shapes.ts', () => ({ useShape: mocks.useShape }));
vi.mock('@tanstack/react-db', () => ({
  useLiveQuery: () => ({ data: mocks.rows, isReady: true }),
}));
const fetchMock = vi.mocked(fetchSearch);

const WORKSPACE: SessionWorkspace = {
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'me',
  role: 'member',
};
const ENG: SyncedTeam = {
  id: 't1',
  workspace_id: 'w1',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
};
const OPS: SyncedTeam = {
  id: 't2',
  workspace_id: 'w1',
  key: 'OPS',
  name: 'Operations',
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
};

const hit = (identifier: string, over: Partial<SearchHitDto> = {}): SearchHitDto => ({
  kind: 'issue',
  id: `id-${identifier}`,
  teamId: ENG.id,
  identifier,
  title: `Title of ${identifier}`,
  priority: 0,
  archived: false,
  state: { name: 'Todo', type: 'unstarted', color: '#aaaaaa' },
  match: 'title',
  snippet: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});
const answer = (...hits: SearchHitDto[]): SearchResultDto => ({ hits });

function shell(over: Partial<ShellState> = {}): ShellState {
  return { workspace: WORKSPACE, teams: [ENG, OPS], teamsReady: true, team: ENG, ...over };
}
const OTHER_WORKSPACE: SessionWorkspace = { ...WORKSPACE, id: 'w2', name: 'Other', slug: 'other' };
const actions = (): PaletteActions => ({
  workspaces: [WORKSPACE, OTHER_WORKSPACE],
  toggleSidebar: vi.fn(),
  selectWorkspace: vi.fn(),
});
/** The host closes the palette and then runs what was chosen: the test host does both at once. */
const closing = () => vi.fn((then?: () => void) => then?.());

function tree(state: ShellState, onClose = closing(), palette = actions()) {
  return (
    <LocaleProvider locale="en">
      <ShellContext.Provider value={state}>
        <Palette onClose={onClose} actions={palette} />
      </ShellContext.Provider>
    </LocaleProvider>
  );
}
function setup(state: ShellState = shell(), route = '/teams/ENG') {
  window.history.replaceState({}, '', route);
  const onClose = closing();
  const palette = actions();
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const view = render(tree(state, onClose, palette));
  return {
    user,
    onClose,
    palette,
    view,
    rerender: (next: ShellState) => view.rerender(tree(next, onClose, palette)),
  };
}

const flush = () => act(() => vi.advanceTimersByTimeAsync(150));
async function search(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(await screen.findByRole('combobox'), text);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fetchMock.mockReset();
  mocks.useShape.mockClear();
  mocks.rows = [];
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Palette', () => {
  it('asks for two characters first and sends nothing under two', async () => {
    const { user } = setup();

    await search(user, 'a');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText('Type at least two characters to search issues.')).toBeInTheDocument();
  });

  it('shows commands only for an empty query, with no request and no hint', async () => {
    setup();

    expect(await screen.findByRole('option', { name: /Go to Engineering/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Create issue/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Show keyboard shortcuts/ })).toBeInTheDocument();
    expect(screen.queryByText('Issues')).not.toBeInTheDocument();
    expect(screen.queryByText('Type at least two characters to search issues.')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the issues found first, then the commands that name the text', async () => {
    fetchMock.mockResolvedValue(answer(hit('ENG-1', { title: 'My first thing' })));
    const { user } = setup();

    await search(user, 'my');

    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining('My first thing'),
      expect.stringContaining('Go to My issues'),
    ]);
  });

  it('filters the commands by what is typed, without a request for one character', async () => {
    const { user } = setup();

    await search(user, 'o');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('option', { name: /Go to Operations/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Go to Engineering/ })).not.toBeInTheDocument();
  });

  it('choosing a command closes the palette and runs it once', async () => {
    const { user, onClose } = setup();
    const heard = vi.fn();
    const stop = helpStore.subscribe(heard);

    await user.click(await screen.findByRole('option', { name: /Show keyboard shortcuts/ }));
    stop();
    helpStore.close();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('goes to the screen of a command', async () => {
    const { user } = setup();

    await user.click(await screen.findByRole('option', { name: /Go to My issues/ }));

    expect(window.location.pathname).toBe('/my-issues');
  });

  it('hands the shell actions to the commands that need them', async () => {
    const { user, palette } = setup();

    await user.click(await screen.findByRole('option', { name: /Toggle sidebar/ }));
    await user.click(await screen.findByRole('option', { name: /Switch to Other/ }));

    expect(palette.toggleSidebar).toHaveBeenCalledTimes(1);
    expect(palette.selectWorkspace).toHaveBeenCalledWith('w2');
  });

  it('offers no create-issue command on Settings, where no team is on screen', async () => {
    setup(shell(), '/settings');

    expect(await screen.findByRole('option', { name: /Go to My issues/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Create issue/ })).not.toBeInTheDocument();
  });

  it('shows what the server found, with identifier, title and state, in the issue group', async () => {
    fetchMock.mockResolvedValue(answer(hit('ENG-1'), hit('ENG-2')));
    const { user } = setup();

    await search(user, 'ti');

    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(2);
    expect(within(options[0] as HTMLElement).getByText('ENG-1')).toBeInTheDocument();
    expect(within(options[0] as HTMLElement).getByText('Title of ENG-1')).toBeInTheDocument();
  });

  it('shows the newest answer when an older, slower one arrives after it', async () => {
    let releaseOld: (value: SearchResultDto) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (releaseOld = resolve)));
    fetchMock.mockResolvedValueOnce(answer(hit('NEW-1')));
    const { user } = setup();

    await search(user, 'ab');
    await search(user, 'c');
    await act(async () => releaseOld(answer(hit('OLD-1'))));

    expect(await screen.findByText('NEW-1')).toBeInTheDocument();
    expect(screen.queryByText('OLD-1')).not.toBeInTheDocument();
  });

  it('adds the include-archived choice to the request and marks archived hits', async () => {
    fetchMock.mockResolvedValue(answer(hit('ENG-1'), hit('ENG-2', { archived: true })));
    const { user } = setup();
    await search(user, 'ti');
    expect(fetchMock.mock.calls[0]?.[1]).toEqual({ q: 'ti', includeArchived: false });

    await user.click(screen.getByRole('switch', { name: 'Include archived' }));
    await flush();

    expect(fetchMock.mock.calls.at(-1)?.[1]).toEqual({ q: 'ti', includeArchived: true });
    expect(await screen.findByText('Archived')).toBeInTheDocument();
  });

  it('draws marks on the right characters after an emoji', async () => {
    fetchMock.mockResolvedValue(
      answer(
        hit('ENG-1', { match: 'description', snippet: { text: 'é😀 quokka', marks: [[4, 10]] } }),
      ),
    );
    const { user } = setup();

    await search(user, 'quokka');

    const marks = await screen.findAllByText('quokka', { selector: 'mark' });
    expect(marks).toHaveLength(1);
    expect(marks[0]?.parentElement).toHaveTextContent('é😀 quokka');
  });

  it('keeps a description that holds an img tag with onerror as text', async () => {
    const markup = '<img src=x onerror=alert(1)> quokka';
    fetchMock.mockResolvedValue(
      answer(hit('ENG-1', { match: 'description', snippet: { text: markup, marks: [[29, 35]] } })),
    );
    const { user } = setup();

    await search(user, 'quokka');

    await screen.findByText('quokka', { selector: 'mark' });
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByRole('listbox')).toHaveTextContent(markup);
  });

  it('opens the issue with the arrow keys and Enter, and closes', async () => {
    fetchMock.mockResolvedValue(answer(hit('ENG-1'), hit('ENG-2')));
    const { user, onClose } = setup();
    await search(user, 'ti');
    await screen.findAllByRole('option');

    await user.keyboard('{ArrowDown}{Enter}');

    expect(window.location.pathname).toBe('/issues/ENG-2');
    expect(onClose).toHaveBeenCalled();
  });

  it('opens the issue under a tap', async () => {
    fetchMock.mockResolvedValue(answer(hit('ENG-1')));
    const { user, onClose } = setup();
    await search(user, 'ti');

    await user.click(await screen.findByRole('option', { name: /ENG-1/ }));

    expect(window.location.pathname).toBe('/issues/ENG-1');
    expect(onClose).toHaveBeenCalled();
  });

  it('closes with Escape', async () => {
    const { user, onClose } = setup();

    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalled();
  });

  it('offline: shows the titles of the team on screen that match, and the note about connection', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    mocks.rows = [
      makeRow(1, { title: 'Caffè macchiato' }).issue,
      makeRow(2, { title: 'Other' }).issue,
    ];
    const { user } = setup();

    await search(user, 'caffe');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await screen.findByRole('option', { name: /Caffè macchiato/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Other/ })).not.toBeInTheDocument();
    expect(
      screen.getByText('Search needs a connection for descriptions and other teams.'),
    ).toBeInTheDocument();
    expect(mocks.useShape).toHaveBeenCalledWith({
      kind: 'issues',
      workspaceId: 'w1',
      teamId: 't1',
    });
  });

  it.each([
    [429, 'rate_limited', 'Too many searches. Try again in a moment.'],
    [503, 'search_timeout', 'The search took too long. Try fewer or more specific words.'],
    [500, 'internal', 'The search failed. Try again.'],
  ])('a %s shows its message and keeps the local results', async (status, code, message) => {
    fetchMock.mockRejectedValue(new ApiError(status, code, 'refused'));
    mocks.rows = [makeRow(1, { title: 'Local match' }).issue];
    const { user } = setup();

    await search(user, 'local');

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Local match/ })).toBeInTheDocument();
  });

  it('opens no shape request on Settings or on My issues, even offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    for (const route of ['/settings', '/my-issues']) {
      const { user, view } = setup(shell(), route);
      await search(user, 'caffe');
      view.unmount();
    }

    expect(mocks.useShape).not.toHaveBeenCalled();
  });

  it('drops the hits of a team the person no longer sees', async () => {
    fetchMock.mockResolvedValue(
      answer(hit('ENG-1'), hit('OPS-1', { teamId: OPS.id, title: 'Ops thing' })),
    );
    const { user, rerender } = setup();
    await search(user, 'th');
    expect(await screen.findByText('Ops thing')).toBeInTheDocument();

    rerender(shell({ teams: [ENG] }));

    expect(screen.queryByText('Ops thing')).not.toBeInTheDocument();
    expect(screen.getByText('Title of ENG-1')).toBeInTheDocument();
  });

  it('writes nothing to web storage', async () => {
    fetchMock.mockResolvedValue(answer(hit('ENG-1')));
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const { user } = setup();

    await search(user, 'ti');
    await screen.findAllByRole('option');
    await user.keyboard('{ArrowDown}{Enter}');

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});
