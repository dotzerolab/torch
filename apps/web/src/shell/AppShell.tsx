import type { Brand } from '@torch/shared/brand';
import type { Locale } from '@torch/shared/i18n';
import { type ReactNode, useEffect, useState } from 'react';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { Dialog } from '../design/components/Dialog.tsx';
import { ToastProvider } from '../design/components/Toast.tsx';
import { LocaleProvider, useT } from '../design/locale.tsx';
import { useTheme } from '../design/theme.ts';
import { useMediaQuery } from '../design/useMediaQuery.ts';
import { UndoToastHost } from '../handoffs/UndoToastHost.tsx';
import { CreateIssueHost } from '../issues/CreateIssueHost.tsx';
import { ShortcutHelp } from '../keys/ShortcutHelp.tsx';
import { useShortcut } from '../keys/useShortcut.ts';
import { navigate, useLocation } from '../navigation.ts';
import { PaletteHost } from '../palette/PaletteHost.tsx';
import { parseRoute, type Route, routeTeamKey } from '../routes.ts';
import { Header } from './Header.tsx';
import { OfflineBanner } from './OfflineBanner.tsx';
import { ShellContext, type ShellState } from './ShellContext.ts';
import { Sidebar } from './Sidebar.tsx';
import { StatusBar } from './StatusBar.tsx';
import { useDeviceSession } from './useDeviceSession.ts';
import { useDeviceStore } from './useDeviceStore.ts';
import { useMembershipWatcher } from './useMembershipWatcher.ts';
import { useOutboxEvents } from './useOutboxEvents.ts';
import { useSignOutElsewhere } from './useSignOutElsewhere.ts';
import { useTeams } from './useTeams.ts';
import { loadWorkspaceChoice, saveWorkspaceChoice } from './workspace-choice.ts';

/** Below this width the sidebar is a drawer opened from the header. */
const PHONE_QUERY = '(max-width: 767px)';

/** The screens of the whole workspace that plan work, and the label the header gives each. */
const PLANNING_SECTIONS: Partial<Record<Route['name'], string>> = {
  projects: 'nav.projects',
  project: 'nav.projects',
  roadmap: 'nav.roadmap',
  teamLoad: 'nav.teamLoad',
  report: 'nav.report',
  initiatives: 'nav.initiatives',
  initiative: 'nav.initiatives',
};

function ShellFrame({
  brand,
  workspaces,
  workspace,
  onSelectWorkspace,
  children,
}: {
  brand: Brand;
  workspaces: SessionWorkspace[];
  workspace: SessionWorkspace;
  onSelectWorkspace: (workspaceId: string) => void;
  children: ReactNode;
}) {
  const t = useT();
  const { resolved } = useTheme();
  const phone = useMediaQuery(PHONE_QUERY);
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const { teams, ready } = useTeams(workspace.id);
  useMembershipWatcher(workspace.id, workspace.memberId);
  useOutboxEvents(workspace.id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const onSettings = route.name === 'settings';
  const onMyIssues = route.name === 'myIssues';
  const onInbox =
    route.name === 'inbox' ||
    route.name === 'handoff' ||
    route.name === 'compose' ||
    route.name === 'sent';
  // The planning screens of the whole workspace: no team is on screen, and the header names the screen.
  const planningSection = PLANNING_SECTIONS[route.name];
  const requestedKey = routeTeamKey(route);
  // An address that names no visible team (a private team of someone else, a typo) shows the first team instead.
  const team = teams.find((candidate) => candidate.key === requestedKey) ?? teams[0] ?? null;
  const state: ShellState = { workspace, teams, teamsReady: ready, team };

  // The bare address (and one that names no screen) goes to the first team, replacing itself in the history.
  const firstTeamKey = teams[0]?.key;
  useEffect(() => {
    if (route.name === 'home' && ready && firstTeamKey) {
      navigate(`/teams/${encodeURIComponent(firstTeamKey)}`, { replace: true });
    }
  }, [route.name, ready, firstTeamKey]);

  useShortcut({ id: 'shell.goInbox', keys: 'g i', labelKey: 'shortcuts.goInbox' }, () =>
    navigate('/inbox'),
  );
  useShortcut({ id: 'shell.goSent', keys: 'g s', labelKey: 'shortcuts.goSent' }, () =>
    navigate('/inbox/sent'),
  );
  useShortcut({ id: 'shell.goProjects', keys: 'g p', labelKey: 'shortcuts.goProjects' }, () =>
    navigate('/projects'),
  );
  useShortcut({ id: 'shell.goRoadmap', keys: 'g r', labelKey: 'shortcuts.goRoadmap' }, () =>
    navigate('/roadmap'),
  );

  const toggleSidebar = () => (phone ? setDrawerOpen((open) => !open) : setCollapsed((c) => !c));
  useShortcut(
    { id: 'shell.toggleSidebar', keys: 'mod+/', labelKey: 'shortcuts.toggleSidebar' },
    toggleSidebar,
  );

  const sidebar = (onNavigate?: () => void) => (
    <Sidebar
      brand={brand}
      theme={resolved}
      workspaces={workspaces}
      workspace={workspace}
      onSelectWorkspace={onSelectWorkspace}
      teams={teams}
      activeTeamKey={
        onSettings || onMyIssues || onInbox || planningSection ? null : (team?.key ?? null)
      }
      onNavigate={onNavigate}
    />
  );

  return (
    <ShellContext.Provider value={state}>
      <div className="shell" data-collapsed={!phone && collapsed ? 'true' : 'false'}>
        <a className="skip-link" href="#main">
          {t('shell.skipToContent')}
        </a>
        {!phone && !collapsed ? <aside className="shell__sidebar">{sidebar()}</aside> : null}
        <div className="shell__column">
          <OfflineBanner workspaceId={workspace.id} />
          <Header
            workspace={workspace}
            team={team}
            section={
              onSettings
                ? t('shell.settings')
                : onMyIssues
                  ? t('shell.myIssues')
                  : onInbox
                    ? t('shell.inbox')
                    : planningSection
                      ? t(planningSection)
                      : undefined
            }
            showSidebarButton={phone || collapsed}
            onOpenSidebar={toggleSidebar}
          />
          <main id="main" className="shell__main" tabIndex={-1}>
            {children}
          </main>
          <StatusBar synced={ready} />
        </div>
      </div>
      {phone ? (
        <Dialog
          variant="drawer"
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          title={t('shell.sidebar')}
          hideTitle
        >
          {sidebar(() => setDrawerOpen(false))}
        </Dialog>
      ) : null}
      <CreateIssueHost />
      <UndoToastHost workspaceId={workspace.id} />
      <PaletteHost actions={{ workspaces, toggleSidebar, selectWorkspace: onSelectWorkspace }} />
      <ShortcutHelp />
    </ShellContext.Provider>
  );
}

/** Holds the frame back until the device store of the workspace is open (or known to be unavailable). */
function DeviceGate({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  return useDeviceStore(workspaceId) ? children : null;
}

/**
 * The frame of every signed-in screen: sidebar (a drawer on a phone), header, the page in `main`, a status line.
 * It also supplies the language, the toast area, the `?` shortcut help and the `Cmd+K` palette to everything inside.
 */
export function AppShell({
  brand,
  workspaces,
  locale,
  children,
}: {
  brand: Brand;
  workspaces: SessionWorkspace[];
  locale: Locale;
  children: ReactNode;
}) {
  // The choice of this tab, from before a reload too; an id that is no longer theirs falls back to the first workspace.
  const [chosenId, setChosenId] = useState<string | null>(loadWorkspaceChoice);
  const selectWorkspace = (workspaceId: string) => {
    saveWorkspaceChoice(workspaceId);
    setChosenId(workspaceId);
  };
  // Above the device gate: a tab that is still opening its store must hear a sign-out in another tab too.
  useSignOutElsewhere();
  const deviceReady = useDeviceSession(workspaces);
  const workspace = workspaces.find((candidate) => candidate.id === chosenId) ?? workspaces[0];
  if (!workspace || !deviceReady) return null;
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        {/* A new workspace starts a new frame: its own team shape, and the sidebar back in its default state. */}
        <DeviceGate key={workspace.id} workspaceId={workspace.id}>
          <ShellFrame
            brand={brand}
            workspaces={workspaces}
            workspace={workspace}
            onSelectWorkspace={selectWorkspace}
          >
            {children}
          </ShellFrame>
        </DeviceGate>
      </ToastProvider>
    </LocaleProvider>
  );
}
