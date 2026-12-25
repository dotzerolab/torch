// Draws the "new issue" dialog and listens for `c`. It sits in the shell, so the header button, the keyboard, a "+" in a
// list, a sub-issue button and the toast of a refused create all open the same dialog.
import { canManageTemplates } from '@torch/shared/permissions';
import { useEffect, useSyncExternalStore } from 'react';
import { useActor } from '../comments/useActor.ts';
import { useToast } from '../design/components/Toast.tsx';
import { useT } from '../design/locale.tsx';
import { useShortcut } from '../keys/useShortcut.ts';
import { useLocation } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { useTemplates } from '../templates/useTemplates.ts';
import { CreateIssueDialog } from './CreateIssueDialog.tsx';
import { createDialog } from './create-store.ts';
import { useTeamData } from './data.ts';
import { localDay } from './model/day.ts';
import { createIssue } from './mutate.ts';

function CreateIssueForTeam({
  workspaceId,
  memberId,
  team,
  initial,
  parentIdentifier,
}: {
  workspaceId: string;
  memberId: string;
  team: SyncedTeam;
  initial: Parameters<typeof CreateIssueDialog>[0]['initial'];
  parentIdentifier: string | undefined;
}) {
  const t = useT();
  const toast = useToast();
  const data = useTeamData(workspaceId, team.id);
  const templates = useTemplates(workspaceId, team.id);
  const { actor, team: access } = useActor(team.id);
  // The states arrive from the device copy in a moment; the dialog needs them for its default state.
  if (!data.statesReady) return null;
  return (
    <CreateIssueDialog
      team={{ id: team.id, workspaceId, key: team.key, name: team.name }}
      data={data}
      meId={memberId}
      today={localDay()}
      initial={initial}
      parentIdentifier={parentIdentifier}
      templates={templates.templates}
      canManageTemplates={access !== null && canManageTemplates(actor, access)}
      onSaveTemplate={async (name, fields) => {
        await templates.create({ name, fields });
        toast.show({ message: t('templates.saved') });
      }}
      // The issue is queued and shown at once. A refusal comes back as a toast with "Edit again" (`useOutboxEvents`).
      onCreate={(input) => {
        createIssue(workspaceId, input).catch(() => {});
      }}
      onClose={createDialog.close}
    />
  );
}

export function CreateIssueHost() {
  const t = useT();
  const toast = useToast();
  const request = useSyncExternalStore(createDialog.subscribe, createDialog.get);
  const { workspace, teams, team } = useShell();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  // An issue belongs to a team: not from Settings or from My Issues, where no team is in view.
  const available =
    team !== null && (route.name === 'team' || route.name === 'teamView' || route.name === 'issue');
  useShortcut(
    { id: 'issues.create', keys: 'c', labelKey: 'shortcuts.issues.create', scope: 'issues' },
    () => createDialog.open(),
    { enabled: available && request === null },
  );
  const target = request
    ? teams.find((candidate) => candidate.id === (request.defaults.teamId ?? team?.id))
    : undefined;
  // A team that is being moved in takes no new issue. Every way in (the key, the palette, a sub-issue button) ends here,
  // so each of them says the same words as the server's refusal and none opens a dialog that could only be refused.
  const held = request !== null && target?.moving_from ? request.seq : null;
  useEffect(() => {
    if (held === null) return;
    createDialog.close();
    toast.show({ message: t('mutation.error.team_moving'), tone: 'error' });
  }, [held, toast, t]);
  if (!request || !target || held !== null) return null;
  const { teamId: _team, ...defaults } = request.defaults;
  return (
    <CreateIssueForTeam
      key={request.seq}
      workspaceId={workspace.id}
      memberId={workspace.memberId}
      team={target}
      initial={defaults}
      parentIdentifier={request.parentIdentifier}
    />
  );
}
