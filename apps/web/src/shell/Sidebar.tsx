import type { Brand } from '@torch/shared/brand';
import {
  FileBarChart,
  FolderKanban,
  Inbox,
  ListTodo,
  LogOut,
  Map as MapIcon,
  RefreshCcw,
  Send,
  Settings,
  Target,
  UserRound,
  Users,
} from 'lucide-react';
import { type MouseEvent, type ReactNode, useState } from 'react';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { useT, useTn } from '../design/locale.tsx';
import type { ResolvedTheme } from '../design/theme.ts';
import { useUnreadCount } from '../inbox/useUnreadCount.ts';
import { SavedViews } from '../issues/SavedViews.tsx';
import { navigate, usePathname } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { signOutWorkspaces } from '../sync/sign-out.ts';
import { useTriageCounts } from '../triage/useTriageCounts.ts';
import { WorkspaceSwitcher } from './WorkspaceSwitcher.tsx';

function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** A link of the sidebar: a plain click moves inside the app, any other click is the browser's own. */
function NavLink({
  href,
  icon,
  current,
  testId,
  className = 'sidebar__item',
  onNavigate,
  children,
}: {
  href: string;
  icon?: ReactNode;
  current: boolean;
  testId?: string;
  className?: string;
  onNavigate?: () => void;
  children: ReactNode;
}) {
  return (
    <a
      className={className}
      href={href}
      data-testid={testId}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        navigate(href);
        onNavigate?.();
      }}
    >
      {icon}
      {children}
    </a>
  );
}

/** The sidebar body, shared by the fixed sidebar (desktop) and the drawer (phone). */
export function Sidebar({
  brand,
  theme,
  workspaces,
  workspace,
  onSelectWorkspace,
  teams,
  activeTeamKey,
  onNavigate,
}: {
  brand: Brand;
  theme: ResolvedTheme;
  workspaces: SessionWorkspace[];
  workspace: SessionWorkspace;
  onSelectWorkspace: (workspaceId: string) => void;
  teams: SyncedTeam[];
  activeTeamKey: string | null;
  /** Called after a link was followed, so a drawer can close. */
  onNavigate?: () => void;
}) {
  const t = useT();
  const tn = useTn();
  const pathname = usePathname();
  const route = parseRoute(pathname);
  const onSettings = route.name === 'settings';
  const onMyIssues = route.name === 'myIssues';
  const onInbox =
    route.name === 'inbox' ||
    route.name === 'handoff' ||
    route.name === 'compose' ||
    route.name === 'sent';
  const unread = useUnreadCount(workspace.id, workspace.memberId);
  const { counts: triageCounts } = useTriageCounts();
  const guest = workspace.role === 'guest';
  // Set while the person is asked whether to sign out with changes that never reached the server.
  const [asking, setAsking] = useState<{ pending: number; answer: (go: boolean) => void } | null>(
    null,
  );
  const requestSignOut = () =>
    signOutWorkspaces(
      workspaces.map((candidate) => candidate.id),
      (pending) => new Promise<boolean>((answer) => setAsking({ pending, answer })),
    );
  const answer = (go: boolean) => {
    asking?.answer(go);
    setAsking(null);
  };
  return (
    <nav className="sidebar" aria-label={t('shell.sidebar')}>
      <WorkspaceSwitcher
        brand={brand}
        theme={theme}
        workspaces={workspaces}
        currentId={workspace.id}
        onSelect={onSelectWorkspace}
      />
      <ul className="sidebar__list">
        <li>
          <a
            className="sidebar__item"
            href="/my-issues"
            data-testid="nav-my-issues"
            aria-current={onMyIssues ? 'page' : undefined}
            onClick={(event) => {
              if (!isPlainClick(event)) return;
              event.preventDefault();
              navigate('/my-issues');
              onNavigate?.();
            }}
          >
            <UserRound size={16} aria-hidden="true" />
            {t('shell.myIssues')}
          </a>
        </li>
        <li>
          <NavLink
            href="/inbox"
            icon={<Inbox size={16} aria-hidden="true" />}
            current={onInbox}
            testId="nav-inbox"
            onNavigate={onNavigate}
          >
            {t('shell.inbox')}
            {unread > 0 ? (
              <>
                <span className="sidebar__count" aria-hidden="true">
                  {unread > 99 ? '99+' : unread}
                </span>
                <span className="visually-hidden">{tn('inbox.unread', unread)}</span>
              </>
            ) : null}
          </NavLink>
          <ul className="sidebar__sub" aria-label={t('shell.inbox')}>
            <li>
              <NavLink
                className="sidebar__item sidebar__item--sub"
                href="/inbox/sent"
                icon={<Send size={14} aria-hidden="true" />}
                current={route.name === 'sent'}
                testId="nav-sent"
                onNavigate={onNavigate}
              >
                {t('nav.sent')}
              </NavLink>
            </li>
            {guest ? null : (
              <>
                <li>
                  <NavLink
                    className="sidebar__item sidebar__item--sub"
                    href="/team-load"
                    icon={<Users size={14} aria-hidden="true" />}
                    current={route.name === 'teamLoad'}
                    testId="nav-team-load"
                    onNavigate={onNavigate}
                  >
                    {t('nav.teamLoad')}
                  </NavLink>
                </li>
                <li>
                  <NavLink
                    className="sidebar__item sidebar__item--sub"
                    href="/report"
                    icon={<FileBarChart size={14} aria-hidden="true" />}
                    current={route.name === 'report'}
                    testId="nav-report"
                    onNavigate={onNavigate}
                  >
                    {t('nav.report')}
                  </NavLink>
                </li>
              </>
            )}
          </ul>
        </li>
      </ul>
      <p className="sidebar__group" id="sidebar-teams">
        {t('shell.teams')}
      </p>
      <ul className="sidebar__list" aria-labelledby="sidebar-teams">
        {teams.map((team) => {
          const href = `/teams/${encodeURIComponent(team.key)}`;
          const waiting = triageCounts.find((count) => count.teamId === team.id)?.count;
          return (
            <li key={team.id}>
              <a
                className="sidebar__item"
                href={href}
                data-testid={`team-${team.key}`}
                aria-current={team.key === activeTeamKey ? 'page' : undefined}
                onClick={(event) => {
                  if (!isPlainClick(event)) return;
                  event.preventDefault();
                  navigate(href);
                  onNavigate?.();
                }}
              >
                <span className="sidebar__team-badge" aria-hidden="true">
                  {Array.from(team.name)[0]?.toUpperCase()}
                </span>
                {team.name}
              </a>
              {team.cycles_enabled || (team.triage_enabled && !guest) ? (
                <ul className="sidebar__sub" aria-label={t('nav.planning')}>
                  {team.cycles_enabled ? (
                    <li>
                      <NavLink
                        className="sidebar__item sidebar__item--sub"
                        href={`${href}/cycles`}
                        icon={<RefreshCcw size={14} aria-hidden="true" />}
                        current={
                          (route.name === 'cycles' || route.name === 'cycle') &&
                          route.key === team.key
                        }
                        onNavigate={onNavigate}
                      >
                        {t('nav.cycles')}
                      </NavLink>
                    </li>
                  ) : null}
                  {team.triage_enabled && !guest ? (
                    <li>
                      <NavLink
                        className="sidebar__item sidebar__item--sub"
                        href={`${href}/triage`}
                        icon={<ListTodo size={14} aria-hidden="true" />}
                        current={route.name === 'triage' && route.key === team.key}
                        onNavigate={onNavigate}
                      >
                        {t('nav.triage')}
                        {waiting ? <span className="sidebar__count">{waiting}</span> : null}
                      </NavLink>
                    </li>
                  ) : null}
                </ul>
              ) : null}
              {team.key === activeTeamKey ? (
                <SavedViews
                  workspaceId={workspace.id}
                  team={team}
                  activeViewId={route.name === 'teamView' ? route.viewId : null}
                  onNavigate={onNavigate}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className="sidebar__group" id="sidebar-planning">
        {t('nav.planning')}
      </p>
      <ul className="sidebar__list" aria-labelledby="sidebar-planning">
        <li>
          <NavLink
            href="/projects"
            icon={<FolderKanban size={16} aria-hidden="true" />}
            current={route.name === 'projects' || route.name === 'project'}
            testId="nav-projects"
            onNavigate={onNavigate}
          >
            {t('nav.projects')}
          </NavLink>
        </li>
        <li>
          <NavLink
            href="/roadmap"
            icon={<MapIcon size={16} aria-hidden="true" />}
            current={route.name === 'roadmap'}
            testId="nav-roadmap"
            onNavigate={onNavigate}
          >
            {t('nav.roadmap')}
          </NavLink>
        </li>
        {guest ? null : (
          <li>
            <NavLink
              href="/initiatives"
              icon={<Target size={16} aria-hidden="true" />}
              current={route.name === 'initiatives' || route.name === 'initiative'}
              testId="nav-initiatives"
              onNavigate={onNavigate}
            >
              {t('nav.initiatives')}
            </NavLink>
          </li>
        )}
      </ul>
      <div className="sidebar__footer">
        <ul className="sidebar__list">
          <li>
            <a
              className="sidebar__item"
              href="/settings/profile"
              data-testid="settings-link"
              aria-current={onSettings ? 'page' : undefined}
              onClick={(event) => {
                if (!isPlainClick(event)) return;
                event.preventDefault();
                navigate('/settings/profile');
                onNavigate?.();
              }}
            >
              <Settings size={16} aria-hidden="true" />
              {t('shell.settings')}
            </a>
          </li>
        </ul>
        <Button
          variant="ghost"
          className="sidebar__signout"
          data-testid="sign-out"
          onClick={() => void requestSignOut()}
        >
          <LogOut size={16} aria-hidden="true" />
          {t('workspace.signOut')}
        </Button>
      </div>
      <Dialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) answer(false);
        }}
        title={t('workspace.signOut.confirmTitle')}
        description={tn('workspace.signOut.confirmBody', asking?.pending ?? 0)}
      >
        <div className="dialog__actions">
          <Button variant="secondary" onClick={() => answer(false)}>
            {t('workspace.signOut.stay')}
          </Button>
          <Button variant="danger" data-testid="sign-out-discard" onClick={() => answer(true)}>
            {t('workspace.signOut.discard')}
          </Button>
        </div>
      </Dialog>
    </nav>
  );
}
