import { useEffect } from 'react';
import { navigate, usePathname } from '../navigation.ts';
import { useShell } from '../shell/ShellContext.ts';
import { TemplatesPage } from '../templates/TemplatesPage.tsx';
import {
  canSeeImportSettings,
  canSeeLabelSettings,
  canSeeTemplateSettings,
  canSeeWorkflowSettings,
} from './access.ts';
import { ConnectAppScreen } from './connect-app/ConnectAppScreen.tsx';
import { ImportScreen } from './import/ImportScreen.tsx';
import { LabelsPage } from './LabelsPage.tsx';
import { MembersPage } from './MembersPage.tsx';
import { NotificationsPage } from './NotificationsPage.tsx';
import { ProfilePage } from './ProfilePage.tsx';
import { SettingsLayout } from './SettingsLayout.tsx';
import { TeamsPage } from './TeamsPage.tsx';
import { WorkflowPage } from './WorkflowPage.tsx';

/**
 * `/settings/profile`, `/teams`, `/members`, `/workflow`, `/labels`, `/templates`, `/import` and `/connect-app`; anything else under `/settings`
 * goes to the profile, and so does a section this role has no tab for (workflow, templates and import for a member or guest,
 * labels for a guest).
 */
export function SettingsScreen() {
  const { workspace } = useShell();
  const pathname = usePathname().replace(/\/+$/, '');
  const known =
    [
      '/settings/profile',
      '/settings/notifications',
      '/settings/teams',
      '/settings/members',
      '/settings/connect-app',
    ].includes(pathname) ||
    (pathname === '/settings/workflow' && canSeeWorkflowSettings(workspace)) ||
    (pathname === '/settings/labels' && canSeeLabelSettings(workspace)) ||
    (pathname === '/settings/templates' && canSeeTemplateSettings(workspace)) ||
    (pathname === '/settings/import' && canSeeImportSettings(workspace));
  useEffect(() => {
    if (!known) navigate('/settings/profile', { replace: true });
  }, [known]);
  if (!known) return null;

  return (
    <SettingsLayout workspace={workspace}>
      {pathname === '/settings/profile' ? <ProfilePage workspace={workspace} /> : null}
      {pathname === '/settings/notifications' ? <NotificationsPage workspace={workspace} /> : null}
      {pathname === '/settings/teams' ? <TeamsPage workspace={workspace} /> : null}
      {pathname === '/settings/members' ? <MembersPage workspace={workspace} /> : null}
      {pathname === '/settings/workflow' ? <WorkflowPage workspace={workspace} /> : null}
      {pathname === '/settings/labels' ? <LabelsPage workspace={workspace} /> : null}
      {pathname === '/settings/templates' ? <TemplatesPage workspace={workspace} /> : null}
      {pathname === '/settings/import' ? <ImportScreen workspace={workspace} /> : null}
      {pathname === '/settings/connect-app' ? <ConnectAppScreen workspace={workspace} /> : null}
    </SettingsLayout>
  );
}
