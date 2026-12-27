// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Brand } from '@torch/shared/brand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { THEME_STORAGE_KEY } from '../design/theme.ts';
import { paletteStore } from '../palette/palette-store.ts';
import { AppShell } from './AppShell.tsx';

vi.mock('./useDeviceStore.ts', () => ({ useDeviceStore: () => true }));
vi.mock('./useDeviceSession.ts', () => ({ useDeviceSession: () => true }));
vi.mock('./useSignOutElsewhere.ts', () => ({ useSignOutElsewhere: () => {} }));
vi.mock('./useMembershipWatcher.ts', () => ({ useMembershipWatcher: () => {} }));
vi.mock('./useOutboxEvents.ts', () => ({ useOutboxEvents: () => {} }));
// The Inbox badge reads the network; the shell tests do not need it.
vi.mock('../inbox/useUnreadCount.ts', () => ({ useUnreadCount: () => 0 }));
vi.mock('./useTeams.ts', () => ({
  useTeams: () => ({
    ready: true,
    teams: [
      { id: 't1', workspace_id: 'w1', key: 'ENG', name: 'Engineering', private: false },
      { id: 't2', workspace_id: 'w1', key: 'OPS', name: 'Operations', private: false },
    ],
  }),
}));

const brand: Brand = {
  productName: 'Acme Tasks',
  logoLight: '/acme/logo-light.svg',
  logoDark: '/acme/logo-dark.svg',
  favicon: '/acme/favicon.svg',
  accentColor: '#3366ff',
  emailSenderName: 'Acme Tasks',
  emailSenderAddress: 'no-reply@acme.example',
};
const workspaces: SessionWorkspace[] = [
  { id: 'w1', name: 'Demo', slug: 'demo', memberId: 'm1', role: 'owner' },
];

/** matchMedia that answers the width queries from window.innerWidth and the colour scheme from `dark`. */
function stubViewport({ width, dark = false }: { width: number; dark?: boolean }) {
  window.innerWidth = width;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-color-scheme')
      ? dark
      : query.includes('max-width')
        ? width < 768
        : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
}

function renderShell() {
  return render(
    <AppShell brand={brand} workspaces={workspaces} locale="en">
      <p>Page content</p>
    </AppShell>,
  );
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  window.history.replaceState({}, '', '/');
  stubViewport({ width: 1280 });
});
afterEach(() => {
  localStorage.clear();
  paletteStore.close();
});

describe('AppShell for a guest', () => {
  it('offers Create issue in the header: a guest creates issues', async () => {
    window.history.replaceState({}, '', '/teams/ENG');
    render(
      <AppShell
        brand={brand}
        workspaces={[{ id: 'w1', name: 'Demo', slug: 'demo', memberId: 'g1', role: 'guest' }]}
        locale="en"
      >
        <p>Page content</p>
      </AppShell>,
    );

    const create = await screen.findByTestId('create-issue');
    expect(create).toHaveTextContent('Create issue');
    expect(create).toBeEnabled();
  });
});

describe('AppShell on a desktop', () => {
  it('shows the brand logo with the product name as its alt text', () => {
    renderShell();
    const logo = screen.getByRole('img', { name: 'Acme Tasks' });
    expect(logo).toHaveAttribute('src', '/acme/logo-light.svg');
  });

  it('shows the dark logo when the theme resolves to dark', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    renderShell();
    expect(screen.getByRole('img', { name: 'Acme Tasks' })).toHaveAttribute(
      'src',
      '/acme/logo-dark.svg',
    );
  });

  it('puts a skip link first in the tab order, pointing at the main region', async () => {
    renderShell();
    await userEvent.tab();
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    expect(skip).toHaveFocus();
    expect(skip).toHaveAttribute('href', '#main');
    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('id', 'main');
    expect(main).toHaveTextContent('Page content');
  });

  it('lists My issues, the Inbox and the synced teams as links', () => {
    renderShell();
    const eng = screen.getByRole('link', { name: /Engineering/ });
    expect(eng).toHaveAttribute('href', '/teams/ENG');
    expect(screen.getByRole('link', { name: /Operations/ })).toHaveAttribute('href', '/teams/OPS');
    expect(screen.getByTestId('nav-my-issues')).toHaveAttribute('href', '/my-issues');
    expect(screen.getByTestId('nav-inbox')).toHaveAttribute('href', '/inbox');
  });

  it('the Inbox is the current page, with no team marked, and g i goes to it', async () => {
    renderShell();
    await userEvent.keyboard('gi');
    expect(window.location.pathname).toBe('/inbox');
    expect(screen.getByTestId('nav-inbox')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Engineering/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Inbox');
  });

  it('g s goes to Sent, which is the Inbox page with no team marked', async () => {
    renderShell();
    await userEvent.keyboard('gs');
    expect(window.location.pathname).toBe('/inbox/sent');
    expect(screen.getByTestId('nav-inbox')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Engineering/ })).not.toHaveAttribute('aria-current');
  });

  it('My issues navigates and is the current page, with no team marked', async () => {
    renderShell();
    await userEvent.click(screen.getByTestId('nav-my-issues'));
    expect(window.location.pathname).toBe('/my-issues');
    expect(screen.getByTestId('nav-my-issues')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Engineering/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('My issues');
  });

  it('an issue address makes the team of its identifier the shell team', () => {
    window.history.replaceState({}, '', '/issues/OPS-12');
    renderShell();
    expect(screen.getByRole('link', { name: /Operations/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Operations');
  });

  it('keeps the query of a team address and still finds the team', () => {
    window.history.replaceState({}, '', '/teams/OPS?group=assignee');
    renderShell();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Operations');
    expect(window.location.search).toBe('?group=assignee');
  });

  it('the home address replaces itself with the first team', () => {
    window.history.replaceState({}, '', '/');
    const length = window.history.length;
    renderShell();
    expect(window.location.pathname).toBe('/teams/ENG');
    expect(window.history.length).toBe(length);
  });

  it('an address of a team nobody can see shows the first team without leaving the address', () => {
    window.history.replaceState({}, '', '/teams/NOPE');
    renderShell();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Engineering');
    expect(window.location.pathname).toBe('/teams/NOPE');
  });

  it('marks the team of the current address and names it in the header', () => {
    window.history.replaceState({}, '', '/teams/OPS');
    renderShell();
    expect(screen.getByRole('link', { name: /Operations/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Operations');
    expect(screen.getByTestId('workspace-name')).toHaveTextContent('Demo');
  });

  it('hides and shows the sidebar with mod+/', () => {
    renderShell();
    expect(screen.getByRole('navigation', { name: 'Sidebar' })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: '/', ctrlKey: true });
    expect(screen.queryByRole('navigation', { name: 'Sidebar' })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: '/', ctrlKey: true });
    expect(screen.getByRole('navigation', { name: 'Sidebar' })).toBeInTheDocument();
  });

  it('applies a theme choice from the theme menu and stores it', async () => {
    renderShell();
    screen.getByRole('button', { name: 'Theme' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.click(await screen.findByRole('menuitem', { name: /Dark/ }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'));
  });

  it('opens the shortcut list with ?', async () => {
    renderShell();
    fireEvent.keyDown(document.body, { key: '?', shiftKey: true });
    expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveTextContent(
      'Toggle sidebar',
    );
  });
});

describe('AppShell for a person with two workspaces', () => {
  const two: SessionWorkspace[] = [
    ...workspaces,
    { id: 'w2', name: 'Second', slug: 'second', memberId: 'm2', role: 'member' },
  ];
  const open = (list = two) =>
    render(
      <AppShell brand={brand} workspaces={list} locale="en">
        <p>Page content</p>
      </AppShell>,
    );
  const shown = () => screen.getAllByTestId('workspace-name')[0]?.textContent;

  async function chooseSecond() {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Switch workspace/ }));
    await user.click(await screen.findByText('Second'));
    await waitFor(() => expect(shown()).toContain('Second'));
  }

  afterEach(() => sessionStorage.clear());

  it('a reload stays in the workspace chosen in this tab', async () => {
    const page = open();
    expect(shown()).toContain('Demo');
    await chooseSecond();
    // A reload is a new page in the same tab: nothing of the old one is left but the storage of the tab.
    page.unmount();
    open();
    expect(shown()).toContain('Second');
  });

  it('shows the first workspace when the chosen one is no longer theirs', async () => {
    const page = open();
    await chooseSecond();
    page.unmount();
    open(workspaces);
    expect(shown()).toContain('Demo');
  });

  it('works without the storage of the tab', async () => {
    const refuse = () => {
      throw new DOMException('no storage', 'SecurityError');
    };
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
    try {
      open();
      expect(shown()).toContain('Demo');
      await chooseSecond();
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});

describe('AppShell on a phone', () => {
  beforeEach(() => stubViewport({ width: 375 }));

  it('keeps the sidebar out until the header button opens it as a dialog', async () => {
    renderShell();
    expect(screen.queryByRole('navigation', { name: 'Sidebar' })).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Open sidebar' });
    await userEvent.click(toggle);
    const dialog = await screen.findByRole('dialog', { name: 'Sidebar' });
    expect(dialog).toHaveTextContent('Engineering');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(toggle).toHaveFocus());
  });

  it('closes the drawer after a team is chosen', async () => {
    renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Open sidebar' }));
    await userEvent.click(await screen.findByRole('link', { name: /Engineering/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(window.location.pathname).toBe('/teams/ENG');
  });
});

describe('AppShell language', () => {
  it('speaks Italian when asked to', () => {
    act(() => {});
    render(
      <AppShell brand={brand} workspaces={workspaces} locale="it">
        <p>Contenuto</p>
      </AppShell>,
    );
    expect(screen.getByRole('link', { name: 'Vai al contenuto' })).toHaveAttribute('href', '#main');
  });
});

describe('the search button', () => {
  it('opens the palette from the header, and Cmd+K does the same', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('combobox')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('combobox')).not.toBeInTheDocument());

    fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
    expect(await screen.findByRole('combobox')).toBeInTheDocument();
  });
});

describe('AppShell planning screens', () => {
  it('g p goes to the projects and g r to the roadmap, and the help lists both', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.keyboard('gp');
    expect(window.location.pathname).toBe('/projects');
    await user.keyboard('gr');
    expect(window.location.pathname).toBe('/roadmap');

    await user.keyboard('?');
    expect(await screen.findByText('Go to projects')).toBeInTheDocument();
    expect(screen.getByText('Go to roadmap')).toBeInTheDocument();
  });

  it('a workspace-wide planning screen names itself in the header and marks no team', () => {
    window.history.replaceState({}, '', '/projects');
    renderShell();

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Projects');
    expect(screen.getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Engineering/ })).not.toHaveAttribute('aria-current');
    expect(screen.queryByTestId('create-issue')).not.toBeInTheDocument();
  });

  it('a project, the roadmap and the initiatives name themselves too', () => {
    for (const [path, title] of [
      ['/projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Projects'],
      ['/roadmap', 'Roadmap'],
      ['/initiatives', 'Initiatives'],
    ] as const) {
      window.history.replaceState({}, '', path);
      const { unmount } = renderShell();
      expect(screen.getByRole('heading', { level: 1 }), path).toHaveTextContent(title);
      unmount();
    }
  });

  it('the cycles and the triage queue of a team make it the shell team', () => {
    for (const path of ['/teams/OPS/cycles', '/teams/OPS/cycles/2', '/teams/OPS/triage']) {
      window.history.replaceState({}, '', path);
      const { unmount } = renderShell();
      expect(screen.getByRole('heading', { level: 1 }), path).toHaveTextContent('Operations');
      expect(screen.getByRole('link', { name: /Operations/ }), path).toHaveAttribute(
        'aria-current',
        'page',
      );
      unmount();
    }
  });

  it('does not leave the planning address for the first team', () => {
    window.history.replaceState({}, '', '/roadmap');
    renderShell();

    expect(window.location.pathname).toBe('/roadmap');
  });
});
