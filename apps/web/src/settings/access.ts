// What the settings screens may offer the signed-in person. These helpers only decide what to show: the server
// answers every write on its own rules, so a screen that offers too much is refused, never trusted.
import {
  type Actor,
  canChangeMemberRole,
  canGrantRole,
  canManageLabels,
  canManageMembers,
  type MemberAccess,
  type Role,
} from '@torch/shared/permissions';
import type { SessionWorkspace } from '../auth/useSession.ts';

export const ROLES: readonly Role[] = ['owner', 'admin', 'member', 'guest'];

/** The actor the permission module judges, from what the session says. Team ids are not needed for these rules. */
export function actorOf(workspace: SessionWorkspace): Actor {
  return {
    workspaceId: workspace.id,
    memberId: workspace.memberId,
    role: workspace.role,
    teamIds: new Set(),
  };
}

/** The roles this person may hand out: an owner all four, an admin member and guest, anybody else none. */
export function assignableRoles(actor: Actor): Role[] {
  return ROLES.filter((role) => canGrantRole(actor, role));
}

/**
 * The roles to list for one row of the member table and whether the select may be used. A row the actor may not
 * change (their own, or an admin or owner for an admin) lists its current role only.
 */
export function roleChoices(
  actor: Actor,
  target: MemberAccess,
): { roles: Role[]; editable: boolean } {
  const roles = assignableRoles(actor);
  const editable = roles.some(
    (role) => role !== target.role && canChangeMemberRole(actor, target, role),
  );
  return { roles: editable ? roles : [target.role], editable };
}

/** The workflow screen is for owners and admins (`canManageWorkflow` decides per team on the server). */
export function canSeeWorkflowSettings(workspace: SessionWorkspace): boolean {
  return workspace.role === 'owner' || workspace.role === 'admin';
}

/** The labels screen is for everybody but guests, who read labels and do not define them. */
export function canSeeLabelSettings(workspace: SessionWorkspace): boolean {
  return workspace.role !== 'guest';
}

/** The templates screen is for owners and admins (the server lets them manage the templates of the teams they can see). */
export function canSeeTemplateSettings(workspace: SessionWorkspace): boolean {
  return workspace.role === 'owner' || workspace.role === 'admin';
}

/** The import screen brings a whole workspace in from another tool: owners and admins only (the server decides again). */
export function canSeeImportSettings(workspace: SessionWorkspace): boolean {
  return workspace.role === 'owner' || workspace.role === 'admin';
}

/**
 * May this person edit the labels of a scope: `team` null is the workspace's own labels (owners and admins), a team
 * is one the person can see (the list they pick from only holds those).
 */
export function canEditLabels(workspace: SessionWorkspace, team: { id: string } | null): boolean {
  const actor = { ...actorOf(workspace), teamIds: new Set(team ? [team.id] : []) };
  return canManageLabels(
    actor,
    team ? { id: team.id, workspaceId: workspace.id, private: false } : null,
  );
}

export type SettingsSectionId =
  | 'profile'
  | 'notifications'
  | 'teams'
  | 'workflow'
  | 'labels'
  | 'templates'
  | 'members'
  | 'import'
  | 'connect-app';

/**
 * The sections of Settings this person has a tab for, in the order of the tabs. The tabs and the palette's commands both
 * read this list, so a section nobody may use is offered nowhere.
 */
export function settingsSections(workspace: SessionWorkspace): SettingsSectionId[] {
  return [
    'profile',
    'notifications',
    'teams',
    ...(canSeeWorkflowSettings(workspace) ? (['workflow'] as const) : []),
    ...(canSeeLabelSettings(workspace) ? (['labels'] as const) : []),
    ...(canSeeTemplateSettings(workspace) ? (['templates'] as const) : []),
    ...(canManageMembers(actorOf(workspace)) ? (['members'] as const) : []),
    ...(canSeeImportSettings(workspace) ? (['import'] as const) : []),
    // Everybody may connect an app as themselves, guests too: what the app sees is capped by the role.
    'connect-app',
  ];
}
