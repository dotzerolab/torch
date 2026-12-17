// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteScreen } from './App.tsx';
import { LocaleProvider } from './design/locale.tsx';

// The issue screens read the shell and the network; here they only need to be told apart.
vi.mock('./issues/IssuesScreen.tsx', () => ({ IssuesScreen: () => <p>issues screen</p> }));
vi.mock('./settings/SettingsScreen.tsx', () => ({ SettingsScreen: () => <p>settings screen</p> }));
// The cycles screens read the shell and the sync shapes: here they only need to be told apart.
vi.mock('./cycles/CyclesScreen.tsx', () => ({ CyclesScreen: () => <p>cycles screen</p> }));
vi.mock('./cycles/CycleScreen.tsx', () => ({ CycleScreen: () => <p>cycle screen</p> }));
// The triage queue reads the shell and the sync shapes: here it only needs to be told apart.
vi.mock('./triage/TriageScreen.tsx', () => ({ TriageScreen: () => <p>triage screen</p> }));

// The project screens read the shell and the store of projects: here they only need to be told apart.
vi.mock('./projects/ProjectsScreen.tsx', () => ({ ProjectsScreen: () => <p>projects screen</p> }));
vi.mock('./initiatives/InitiativesScreen.tsx', () => ({
  InitiativesScreen: () => <p>initiatives screen</p>,
}));
vi.mock('./initiatives/InitiativeScreen.tsx', () => ({
  InitiativeScreen: () => <p>initiative screen</p>,
}));
// The roadmap reads the shell and the store of projects: here it only needs to be told apart.
vi.mock('./roadmap/RoadmapScreen.tsx', () => ({ RoadmapScreen: () => <p>roadmap screen</p> }));

// The Inbox reads the shell and the network: here it only needs to be told apart.
vi.mock('./inbox/InboxScreen.tsx', () => ({ InboxScreen: () => <p>inbox screen</p> }));

// The composer reads the shell, the network and the editor: here it only needs to be told apart.
vi.mock('./handoffs/ComposeScreen.tsx', () => ({ ComposeScreen: () => <p>compose screen</p> }));

vi.mock('./handoffs/SentScreen.tsx', () => ({ SentScreen: () => <p>sent screen</p> }));
vi.mock('./handoffs/TeamLoadScreen.tsx', () => ({ TeamLoadScreen: () => <p>team load screen</p> }));
vi.mock('./handoffs/ReportScreen.tsx', () => ({ ReportScreen: () => <p>report screen</p> }));

const GUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function at(path: string, locale: 'en' | 'it' = 'en') {
  window.history.replaceState({}, '', path);
  return render(
    <LocaleProvider locale={locale}>
      <RouteScreen locale={locale} />
    </LocaleProvider>,
  );
}

afterEach(() => window.history.replaceState({}, '', '/'));

describe('RouteScreen', () => {
  it('/roadmap opens the roadmap, not the issue list', async () => {
    at('/roadmap');

    expect(await screen.findByText('roadmap screen')).toBeInTheDocument();
    expect(screen.queryByText('issues screen')).not.toBeInTheDocument();
  });

  it.each([
    ['/teams/ENG/cycles', 'cycles screen'],
    ['/teams/ENG/cycles/3', 'cycle screen'],
  ])('%s opens its own screen, not the issue list', async (path, text) => {
    at(path);

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText('issues screen')).not.toBeInTheDocument();
  });

  it('/teams/ENG/triage opens the triage queue, not the issue list', async () => {
    at('/teams/ENG/triage');

    expect(await screen.findByText('triage screen')).toBeInTheDocument();
    expect(screen.queryByText('issues screen')).not.toBeInTheDocument();
  });

  it('/inbox and a handoff inside it open the Inbox, not the issue list', async () => {
    at('/inbox');
    expect(await screen.findByText('inbox screen')).toBeInTheDocument();
    expect(screen.queryByText('issues screen')).not.toBeInTheDocument();
    cleanup();
    at(`/inbox/handoffs/${GUID}`);
    expect(await screen.findByText('inbox screen')).toBeInTheDocument();
  });

  it.each([
    ['/inbox/sent', 'sent screen'],
    ['/team-load', 'team load screen'],
    ['/report', 'report screen'],
  ])('%s opens its own screen', async (path, text) => {
    at(path);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText('issues screen')).not.toBeInTheDocument();
  });

  it('/inbox/new opens the composer', async () => {
    at('/inbox/new');
    expect(await screen.findByText('compose screen')).toBeInTheDocument();
    expect(screen.queryByText('inbox screen')).not.toBeInTheDocument();
  });

  it('/projects opens the projects list', async () => {
    at('/projects');

    expect(await screen.findByText('projects screen')).toBeInTheDocument();
    expect(screen.queryByText('issues screen')).not.toBeInTheDocument();
  });

  it('/initiatives and /initiatives/:id open the initiative screens', async () => {
    at('/initiatives');
    expect(await screen.findByText('initiatives screen')).toBeInTheDocument();
    cleanup();
    at(`/initiatives/${GUID}`);
    expect(await screen.findByText('initiative screen')).toBeInTheDocument();
  });

  it('keeps the settings and issue routes where they were', async () => {
    at('/settings/profile');
    expect(await screen.findByText('settings screen')).toBeInTheDocument();
  });

  it('shows the issue screens for a team, an issue, My issues and an address it does not know', () => {
    for (const path of ['/teams/ENG', '/issues/ENG-1', '/my-issues', '/nope']) {
      const { unmount } = at(path);
      expect(screen.getByText('issues screen'), path).toBeInTheDocument();
      unmount();
    }
  });
});
