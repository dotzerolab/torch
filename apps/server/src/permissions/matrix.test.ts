// The permission matrix: every role x object x action, written out by hand from the spec (§6) and the
// decisions of the project, then evaluated against the real functions of the shared permission module.
// The expectations are NOT computed from the code under test: change a rule and this file has to change
// with it, on purpose.
//
// Adding an object type (OBJECT_TYPES) fails `typecheck` until `MATRIX` and `EVALUATORS` have an entry for
// it, and fails the completeness tests below until it has rows. Later sub-phases append their objects here.
//
// The last section asks the same questions of the running app: one row per endpoint case (test/endpoints.ts) with
// the status every role must get, and a completeness test that every case has a row and every row a case. A new
// object type needs rows in both places.
import {
  type Actor,
  canAddSelfToTeam,
  canAddTeamToProject,
  canAssignTeamToServiceAccount,
  canAttach,
  canBeMentioned,
  canChangeMemberRole,
  canComment,
  canConfigureTeamSettings,
  canCreateInitiative,
  canCreateIssue,
  canCreateProject,
  canCreateView,
  canDeactivateMember,
  canDeleteComment,
  canDeleteProjectUpdate,
  canDeleteView,
  canEditComment,
  canEditDocuments,
  canEditIssue,
  canEditProject,
  canEditProjectUpdate,
  canEditView,
  canGrantRole,
  canInvite,
  canListPrivateTeams,
  canManageCycle,
  canManageHandoff,
  canManageInitiative,
  canManageInvite,
  canManageLabels,
  canManageMcpGrant,
  canManageMembers,
  canManageMemberToken,
  canManageServiceAccounts,
  canManageTeamMembership,
  canManageTeams,
  canManageTemplates,
  canManageWorkflow,
  canPostProjectUpdate,
  canReadDocuments,
  canReadHandoff,
  canReadNotification,
  canRemoveAttachment,
  canRunImport,
  canSearchIssues,
  canSeeAllMcpAccess,
  canSeeCycle,
  canSeeInitiative,
  canSeeMcpCalls,
  canSeeMember,
  canSeeMemberEmail,
  canSeeNotificationSubject,
  canSeeProject,
  canSeeTeam,
  canSeeTeamLoad,
  canSeeView,
  canSendHandoff,
  canSetHandoffStatus,
  canTriage,
  canUploadHandoffFile,
  canUseTemplates,
  type HandoffAccess,
  type McpAccessRow,
  type NotificationAccess,
  OBJECT_TYPES,
  type ObjectType,
  type Role,
  type TeamAccess,
} from '@torch/shared/permissions';
import { beforeAll, describe, expect, it } from 'vitest';
import { createWorld, ENDPOINTS, type World } from '../test/endpoints.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { type HttpRow, http } from './http-row.ts';
import { CYCLE_HTTP_ROWS } from './http-rows-cycles.ts';
import { HANDOFF_FILE_HTTP_ROWS } from './http-rows-handoff-files.ts';
import { IMPORT_HTTP_ROWS } from './http-rows-import.ts';
import { PROJECT_HTTP_ROWS } from './http-rows-projects.ts';
import { TRIAGE_HTTP_ROWS } from './http-rows-triage.ts';

const ROLES: readonly Role[] = ['owner', 'admin', 'member', 'guest'];

type Relation =
  | 'in team'
  | 'not in team, public'
  | 'not in team, private'
  | 'other workspace'
  // Handoffs (P2): how the actor stands to the handoff or to the person it goes to.
  | 'sender'
  | 'sender of an unreleased handoff'
  | 'sender of a canceled handoff'
  | 'recipient'
  | 'recipient of an unreleased handoff'
  | 'recipient of a canceled handoff'
  | 'not a party'
  // Tokens, connections and call rows: whose row it is.
  | 'own row'
  | "another member's row"
  // Relations of a project, which spans teams: the list of its teams decides. The actor is in TEAM only for the
  // first one.
  | 'project: team of the actor'
  | 'project: public team, actor not in it'
  | 'project: only a private team the actor is not in'
  | 'project: mixed, one team visible and one hidden';
type MatrixRow = { action: string; roles: Record<Role, boolean>; relation?: Relation };

const row = (
  action: string,
  owner: boolean,
  admin: boolean,
  member: boolean,
  guest: boolean,
  relation?: Relation,
): MatrixRow => ({
  action,
  roles: { owner, admin, member, guest },
  ...(relation ? { relation } : {}),
});

const NOBODY = (action: string, relation?: Relation) =>
  row(action, false, false, false, false, relation);

/**
 * Expected answers, per object. Relations: for team-scoped objects `in team` is "the actor belongs to the team",
 * `not in team, public` and `not in team, private` are teams the actor is not a member of, and `other workspace`
 * is anything that belongs to another workspace (the actor is even listed in a team with the same id there).
 * For `member` rows, `in team` means "the target shares a team with the actor".
 */
export const MATRIX: Record<ObjectType, MatrixRow[]> = {
  member: [
    // Every member sees the people of the workspace; a guest sees only themselves and who shares a team.
    row('view', true, true, true, true, 'in team'),
    row('view', true, true, true, false, 'not in team, public'),
    NOBODY('view', 'other workspace'),
    // Emails: owner and admin only.
    row('view email', true, true, false, false),
    // Role changes: an owner moves anybody, an admin moves members and guests between member and guest only,
    // nobody changes their own role.
    row('change role: member to guest', true, true, false, false),
    row('change role: guest to member', true, true, false, false),
    row('change role: member to admin', true, false, false, false),
    row('change role: admin to member', true, false, false, false),
    row('change role: admin to owner', true, false, false, false),
    row('change role: owner to admin', true, false, false, false),
    NOBODY('change role: own role'),
    NOBODY('change role: member to guest', 'other workspace'),
    NOBODY('change role: guest to member', 'other workspace'),
    NOBODY('change role: member to admin', 'other workspace'),
    NOBODY('change role: admin to member', 'other workspace'),
    NOBODY('change role: admin to owner', 'other workspace'),
    NOBODY('change role: owner to admin', 'other workspace'),
    // Deactivation (and reactivation): owner anybody, admin members and guests, nobody themselves.
    row('deactivate: member', true, true, false, false),
    row('deactivate: guest', true, true, false, false),
    row('deactivate: admin', true, false, false, false),
    row('deactivate: owner', true, false, false, false),
    NOBODY('deactivate: self'),
    NOBODY('deactivate: member', 'other workspace'),
    NOBODY('deactivate: guest', 'other workspace'),
    NOBODY('deactivate: admin', 'other workspace'),
    NOBODY('deactivate: owner', 'other workspace'),
  ],
  invite: [
    // Inviting follows the role being granted: only an owner invites an admin or an owner.
    row('create guest', true, true, false, false),
    row('create member', true, true, false, false),
    row('create admin', true, false, false, false),
    row('create owner', true, false, false, false),
    // An invite for the address of a DEACTIVATED member brings that person back (a reactivation), so it also needs the
    // right to grant the role they have now: an admin never reactivates an admin or an owner, by any route.
    row('create for a deactivated member', true, true, false, false),
    row('create for a deactivated guest', true, true, false, false),
    row('create for a deactivated admin', true, false, false, false),
    row('create for a deactivated owner', true, false, false, false),
    // Resend and revoke follow the role the invite carries, like creating it; an invite of another workspace is
    // closed to everybody.
    row('resend a guest invite', true, true, false, false),
    row('resend a member invite', true, true, false, false),
    row('resend an admin invite', true, false, false, false),
    row('resend an owner invite', true, false, false, false),
    NOBODY('resend a guest invite', 'other workspace'),
    NOBODY('resend a member invite', 'other workspace'),
    NOBODY('resend an admin invite', 'other workspace'),
    NOBODY('resend an owner invite', 'other workspace'),
    row('revoke a guest invite', true, true, false, false),
    row('revoke a member invite', true, true, false, false),
    row('revoke an admin invite', true, false, false, false),
    row('revoke an owner invite', true, false, false, false),
    NOBODY('revoke a guest invite', 'other workspace'),
    NOBODY('revoke a member invite', 'other workspace'),
    NOBODY('revoke an admin invite', 'other workspace'),
    NOBODY('revoke an owner invite', 'other workspace'),
  ],
  team: [
    // Public teams are visible to everyone except guests who are not in them; private ones only to members.
    row('view', true, true, true, true, 'in team'),
    row('view', true, true, true, false, 'not in team, public'),
    NOBODY('view', 'not in team, private'),
    NOBODY('view', 'other workspace'),
    // Only owners and admins create and edit teams.
    row('create', true, true, false, false),
    // Editing needs a team the actor can see: a private team they are not in is closed until they join it.
    row('update', true, true, false, false, 'in team'),
    row('update', true, true, false, false, 'not in team, public'),
    NOBODY('update', 'not in team, private'),
    NOBODY('update', 'other workspace'),
    // Management-only directory of private teams: key, name and member count, never issues.
    row('list private directory', true, true, false, false),
  ],
  team_membership: [
    // Add or remove people of a team the actor can see: owner and admin only.
    row('add or remove', true, true, false, false, 'in team'),
    row('add or remove', true, true, false, false, 'not in team, public'),
    NOBODY('add or remove', 'not in team, private'),
    NOBODY('add or remove', 'other workspace'),
    // An owner or admin may add themselves to any team of the workspace, a private one included (audited).
    row('add self', true, true, false, false, 'in team'),
    row('add self', true, true, false, false, 'not in team, public'),
    row('add self', true, true, false, false, 'not in team, private'),
    NOBODY('add self', 'other workspace'),
  ],
  issue: [
    // Issues follow their team, for every role.
    row('view', true, true, true, true, 'in team'),
    row('view', true, true, true, false, 'not in team, public'),
    NOBODY('view', 'not in team, private'),
    NOBODY('view', 'other workspace'),
    // A guest edits only the issues they created; owner, admin and member edit every issue of a team they see.
    row('edit own', true, true, true, true, 'in team'),
    row('edit own', true, true, true, false, 'not in team, public'),
    NOBODY('edit own', 'not in team, private'),
    NOBODY('edit own', 'other workspace'),
    row('edit other', true, true, true, false, 'in team'),
    row('edit other', true, true, true, false, 'not in team, public'),
    NOBODY('edit other', 'not in team, private'),
    NOBODY('edit other', 'other workspace'),
    // Creating an issue needs only to see the team: a guest creates issues in the teams they belong to.
    row('create', true, true, true, true, 'in team'),
    row('create', true, true, true, false, 'not in team, public'),
    NOBODY('create', 'not in team, private'),
    NOBODY('create', 'other workspace'),
  ],
  label: [
    // A workspace label: owners and admins. It has no team, so there is no relation to ask about.
    row('manage workspace label', true, true, false, false),
    // A team label: anybody but a guest who can see the team.
    row('manage team label', true, true, true, false, 'in team'),
    row('manage team label', true, true, true, false, 'not in team, public'),
    NOBODY('manage team label', 'not in team, private'),
    NOBODY('manage team label', 'other workspace'),
  ],
  workflow_state: [
    // Owners and admins, for a team they can see.
    row('manage', true, true, false, false, 'in team'),
    row('manage', true, true, false, false, 'not in team, public'),
    NOBODY('manage', 'not in team, private'),
    NOBODY('manage', 'other workspace'),
  ],
  comment: [
    // Comments follow the issue's team, for every role (a guest comments in the teams they belong to).
    row('create', true, true, true, true, 'in team'),
    row('create', true, true, true, false, 'not in team, public'),
    NOBODY('create', 'not in team, private'),
    NOBODY('create', 'other workspace'),
    // Reacting and resolving a thread are open to whoever can comment.
    row('react or resolve', true, true, true, true, 'in team'),
    row('react or resolve', true, true, true, false, 'not in team, public'),
    NOBODY('react or resolve', 'not in team, private'),
    NOBODY('react or resolve', 'other workspace'),
    // Only the author edits a comment; nobody edits another person's, an owner included.
    row('edit own', true, true, true, true, 'in team'),
    row('edit own', true, true, true, false, 'not in team, public'),
    NOBODY('edit own', 'not in team, private'),
    NOBODY('edit own', 'other workspace'),
    NOBODY('edit other', 'in team'),
    NOBODY('edit other', 'not in team, public'),
    NOBODY('edit other', 'not in team, private'),
    NOBODY('edit other', 'other workspace'),
    // The author deletes their own comment; an owner or admin deletes anybody's, for a team they can see.
    row('delete own', true, true, true, true, 'in team'),
    row('delete own', true, true, true, false, 'not in team, public'),
    NOBODY('delete own', 'not in team, private'),
    NOBODY('delete own', 'other workspace'),
    row('delete other', true, true, false, false, 'in team'),
    row('delete other', true, true, false, false, 'not in team, public'),
    NOBODY('delete other', 'not in team, private'),
    NOBODY('delete other', 'other workspace'),
  ],
  attachment: [
    // A guest attaches files in the teams they belong to, like everybody else who sees the team.
    row('add', true, true, true, true, 'in team'),
    row('add', true, true, true, false, 'not in team, public'),
    NOBODY('add', 'not in team, private'),
    NOBODY('add', 'other workspace'),
    // The uploader removes their own file; anybody but a guest removes another person's.
    row('remove own', true, true, true, true, 'in team'),
    row('remove own', true, true, true, false, 'not in team, public'),
    NOBODY('remove own', 'not in team, private'),
    NOBODY('remove own', 'other workspace'),
    row('remove other', true, true, true, false, 'in team'),
    row('remove other', true, true, true, false, 'not in team, public'),
    NOBODY('remove other', 'not in team, private'),
    NOBODY('remove other', 'other workspace'),
  ],
  document: [
    // A team's documents: everybody who sees the team reads them; everybody but a guest edits them.
    row('view', true, true, true, true, 'in team'),
    row('view', true, true, true, false, 'not in team, public'),
    NOBODY('view', 'not in team, private'),
    NOBODY('view', 'other workspace'),
    row('edit', true, true, true, false, 'in team'),
    row('edit', true, true, true, false, 'not in team, public'),
    NOBODY('edit', 'not in team, private'),
    NOBODY('edit', 'other workspace'),
  ],
  saved_view: [
    // A view is read by its owner (personal) or by everyone who sees the team (shared). Nobody reads the personal view
    // of another person, an owner included.
    row('see own personal', true, true, true, true, 'in team'),
    row('see own personal', true, true, true, false, 'not in team, public'),
    NOBODY('see own personal', 'not in team, private'),
    NOBODY('see own personal', 'other workspace'),
    row('see own shared', true, true, true, true, 'in team'),
    row('see own shared', true, true, true, false, 'not in team, public'),
    NOBODY('see own shared', 'not in team, private'),
    NOBODY('see own shared', 'other workspace'),
    NOBODY('see other personal', 'in team'),
    NOBODY('see other personal', 'not in team, public'),
    NOBODY('see other personal', 'not in team, private'),
    NOBODY('see other personal', 'other workspace'),
    row('see other shared', true, true, true, true, 'in team'),
    row('see other shared', true, true, true, false, 'not in team, public'),
    NOBODY('see other shared', 'not in team, private'),
    NOBODY('see other shared', 'other workspace'),
    // Creating: anybody who sees the team makes a personal view; a guest cannot make a shared one.
    row('create personal', true, true, true, true, 'in team'),
    row('create personal', true, true, true, false, 'not in team, public'),
    NOBODY('create personal', 'not in team, private'),
    NOBODY('create personal', 'other workspace'),
    row('create shared', true, true, true, false, 'in team'),
    row('create shared', true, true, true, false, 'not in team, public'),
    NOBODY('create shared', 'not in team, private'),
    NOBODY('create shared', 'other workspace'),
    // Editing: the owner of the view, except a guest while it is shared (a shared view is a team's, and a guest keeps
    // personal views only); for a shared view also an owner or admin. Never the personal view of another person.
    // Deleting: the owner of the view, a guest owner of a shared one included; for a shared view also an owner or admin.
    row('edit own personal', true, true, true, true, 'in team'),
    row('edit own personal', true, true, true, false, 'not in team, public'),
    NOBODY('edit own personal', 'not in team, private'),
    NOBODY('edit own personal', 'other workspace'),
    row('edit own shared', true, true, true, false, 'in team'),
    row('edit own shared', true, true, true, false, 'not in team, public'),
    NOBODY('edit own shared', 'not in team, private'),
    NOBODY('edit own shared', 'other workspace'),
    NOBODY('edit other personal', 'in team'),
    NOBODY('edit other personal', 'not in team, public'),
    NOBODY('edit other personal', 'not in team, private'),
    NOBODY('edit other personal', 'other workspace'),
    row('edit other shared', true, true, false, false, 'in team'),
    row('edit other shared', true, true, false, false, 'not in team, public'),
    NOBODY('edit other shared', 'not in team, private'),
    NOBODY('edit other shared', 'other workspace'),
    row('delete own', true, true, true, true, 'in team'),
    row('delete own', true, true, true, false, 'not in team, public'),
    NOBODY('delete own', 'not in team, private'),
    NOBODY('delete own', 'other workspace'),
    row('delete own shared', true, true, true, true, 'in team'),
    row('delete own shared', true, true, true, false, 'not in team, public'),
    NOBODY('delete own shared', 'not in team, private'),
    NOBODY('delete own shared', 'other workspace'),
    NOBODY('delete other personal', 'in team'),
    NOBODY('delete other personal', 'not in team, public'),
    NOBODY('delete other personal', 'not in team, private'),
    NOBODY('delete other personal', 'other workspace'),
    row('delete other shared', true, true, false, false, 'in team'),
    row('delete other shared', true, true, false, false, 'not in team, public'),
    NOBODY('delete other shared', 'not in team, private'),
    NOBODY('delete other shared', 'other workspace'),
  ],
  search_hit: [
    // Finding an issue is seeing it: the teams the actor can see, and only those. A private team they are not in stays
    // closed to an owner or admin too; a guest finds only the issues of their own teams.
    row('find', true, true, true, true, 'in team'),
    row('find', true, true, true, false, 'not in team, public'),
    NOBODY('find', 'not in team, private'),
    NOBODY('find', 'other workspace'),
  ],
  mention_candidate: [
    // The candidate is offered when they could open the team themselves: a member of it, anybody but a guest for a public
    // team, nobody else. The role is the candidate's.
    row('be mentioned', true, true, true, true, 'in team'),
    row('be mentioned', true, true, true, false, 'not in team, public'),
    NOBODY('be mentioned', 'not in team, private'),
    NOBODY('be mentioned', 'other workspace'),
  ],
  issue_template: [
    // Using a template is seeing the team (a guest included); managing needs an owner or admin who sees it.
    row('use', true, true, true, true, 'in team'),
    row('use', true, true, true, false, 'not in team, public'),
    NOBODY('use', 'not in team, private'),
    NOBODY('use', 'other workspace'),
    row('manage', true, true, false, false, 'in team'),
    row('manage', true, true, false, false, 'not in team, public'),
    NOBODY('manage', 'not in team, private'),
    NOBODY('manage', 'other workspace'),
  ],
  service_account: [
    // Making accounts and tokens, changing an account's teams, deactivating it: owner and admin. A guest or a member
    // never; a service account is itself a guest, so a leaked token can never make another token.
    row('manage', true, true, false, false),
    // A team listed on an account must be one the actor sees: a public team, or a private team they belong to.
    row('list a team on an account', true, true, false, false, 'in team'),
    row('list a team on an account', true, true, false, false, 'not in team, public'),
    NOBODY('list a team on an account', 'not in team, private'),
    NOBODY('list a team on an account', 'other workspace'),
  ],
  handoff: [
    // A handoff is private to its sender and its recipients. No role grants a read: an owner or an admin who is not a
    // party reads nothing, and a recipient reads only once it is released and not canceled.
    row('read', true, true, true, true, 'sender'),
    row('read', true, true, true, true, 'sender of an unreleased handoff'),
    row('read', true, true, true, true, 'sender of a canceled handoff'),
    row('read', true, true, true, true, 'recipient'),
    NOBODY('read', 'recipient of an unreleased handoff'),
    NOBODY('read', 'recipient of a canceled handoff'),
    NOBODY('read', 'not a party'),
    NOBODY('read', 'other workspace'),
    // Sending: to an active person the actor can see, in the same workspace; never to oneself or a service account.
    row('send to a visible person', true, true, true, true),
    NOBODY('send to a visible person', 'other workspace'),
    row('send to a person who shares no team', true, true, true, false),
    NOBODY('send to a person who shares no team', 'other workspace'),
    // A guest receives handoffs only from people they can see: a guest who shares no team with the sender is closed to
    // every role, the sender's own sight of them notwithstanding.
    NOBODY('send to a guest who shares no team'),
    NOBODY('send to a guest who shares no team', 'other workspace'),
    row('send to a guest who shares a team', true, true, true, true),
    NOBODY('send to a guest who shares a team', 'other workspace'),
    NOBODY('send to a service account'),
    NOBODY('send to a service account', 'other workspace'),
    NOBODY('send to a deactivated person'),
    NOBODY('send to a deactivated person', 'other workspace'),
    NOBODY('send to oneself'),
    NOBODY('send to oneself', 'other workspace'),
    // A status is the recipient's own: the sender does not set it for them, and nobody sets someone else's.
    row('set own status', true, true, true, true, 'recipient'),
    NOBODY('set own status', 'sender'),
    NOBODY('set own status', 'recipient of an unreleased handoff'),
    NOBODY('set own status', 'recipient of a canceled handoff'),
    NOBODY('set own status', 'not a party'),
    NOBODY('set own status', 'other workspace'),
    NOBODY("set someone else's status", 'sender'),
    NOBODY("set someone else's status", 'recipient'),
    NOBODY("set someone else's status", 'not a party'),
    NOBODY("set someone else's status", 'other workspace'),
    // Nudge, cancel, close for and undo are the sender's, whatever their role; a recipient never.
    row('nudge', true, true, true, true, 'sender'),
    NOBODY('nudge', 'recipient'),
    NOBODY('nudge', 'not a party'),
    NOBODY('nudge', 'other workspace'),
    row('cancel', true, true, true, true, 'sender'),
    NOBODY('cancel', 'recipient'),
    NOBODY('cancel', 'not a party'),
    NOBODY('cancel', 'other workspace'),
    // Team load and the report show who has what to every non-guest member.
    row('see team load', true, true, true, false),
    // A file is part of its handoff: the same parties, the same stages. Uploading (staging) one is for any active
    // person whatever their role, a guest included; who may receive it is judged when the handoff is sent.
    row('read a file', true, true, true, true, 'sender'),
    row('read a file', true, true, true, true, 'sender of an unreleased handoff'),
    row('read a file', true, true, true, true, 'sender of a canceled handoff'),
    row('read a file', true, true, true, true, 'recipient'),
    NOBODY('read a file', 'recipient of an unreleased handoff'),
    NOBODY('read a file', 'recipient of a canceled handoff'),
    NOBODY('read a file', 'not a party'),
    NOBODY('read a file', 'other workspace'),
    row('upload a file', true, true, true, true),
    NOBODY('upload a file as a service account'),
    NOBODY('upload a file as a deactivated person'),
  ],

  notification: [
    // A notification belongs to its recipient alone. No role grants a read: an owner or an admin who is not the recipient
    // reads, marks and archives nothing, and a guest has notifications like anyone else.
    row('read', true, true, true, true, 'recipient'),
    NOBODY('read', 'not a party'),
    NOBODY('read', 'other workspace'),
    row('mark read', true, true, true, true, 'recipient'),
    NOBODY('mark read', 'not a party'),
    NOBODY('mark read', 'other workspace'),
    row('archive', true, true, true, true, 'recipient'),
    NOBODY('archive', 'not a party'),
    NOBODY('archive', 'other workspace'),
    // What a notification is about is shown only to someone who can see the issue's team, whatever its recipient.
    row('see the subject', true, true, true, true, 'in team'),
    row('see the subject', true, true, true, false, 'not in team, public'),
    NOBODY('see the subject', 'not in team, private'),
    NOBODY('see the subject', 'other workspace'),
    // A subject with no team hides nothing. A handoff is not that case: it is judged by who may read it (`canReadHandoff`).
    row('see a subject without a team', true, true, true, true),
  ],

  cycle: [
    // Reading the cycles of a team is seeing the team; renaming or completing one is for everybody but a guest.
    row('view', true, true, true, true, 'in team'),
    row('view', true, true, true, false, 'not in team, public'),
    NOBODY('view', 'not in team, private'),
    NOBODY('view', 'other workspace'),
    row('manage', true, true, true, false, 'in team'),
    row('manage', true, true, true, false, 'not in team, public'),
    NOBODY('manage', 'not in team, private'),
    NOBODY('manage', 'other workspace'),
  ],
  team_settings: [
    // Anyone who sees the team reads its settings; only an owner or admin who sees it changes them.
    row('view', true, true, true, true, 'in team'),
    row('view', true, true, true, false, 'not in team, public'),
    NOBODY('view', 'not in team, private'),
    NOBODY('view', 'other workspace'),
    row('edit', true, true, false, false, 'in team'),
    row('edit', true, true, false, false, 'not in team, public'),
    NOBODY('edit', 'not in team, private'),
    NOBODY('edit', 'other workspace'),
  ],
  project: [
    // A project is seen through any one of its teams. A guest sees it only through a team they belong to; a private
    // team the actor is not in never counts, an owner or admin included.
    row('view', true, true, true, true, 'project: team of the actor'),
    row('view', true, true, true, false, 'project: public team, actor not in it'),
    NOBODY('view', 'project: only a private team the actor is not in'),
    row('view', true, true, true, false, 'project: mixed, one team visible and one hidden'),
    NOBODY('view', 'other workspace'),
    // Creating needs every team of the new project to be visible, and not being a guest.
    row('create', true, true, true, false, 'project: team of the actor'),
    row('create', true, true, true, false, 'project: public team, actor not in it'),
    NOBODY('create', 'project: only a private team the actor is not in'),
    NOBODY('create', 'project: mixed, one team visible and one hidden'),
    NOBODY('create', 'other workspace'),
    // Editing (also archive, members and milestones) needs to see EVERY team of the project, and not to be a guest.
    row('edit', true, true, true, false, 'project: team of the actor'),
    row('edit', true, true, true, false, 'project: public team, actor not in it'),
    NOBODY('edit', 'project: only a private team the actor is not in'),
    // Read through one team, edited only by someone who sees all of them.
    NOBODY('edit', 'project: mixed, one team visible and one hidden'),
    NOBODY('edit', 'other workspace'),
    // Adding a team: the actor must see the team being added, as well as edit the project.
    row('add a visible team', true, true, true, false, 'project: team of the actor'),
    row('add a visible team', true, true, true, false, 'project: public team, actor not in it'),
    NOBODY('add a visible team', 'project: only a private team the actor is not in'),
    NOBODY('add a visible team', 'project: mixed, one team visible and one hidden'),
    NOBODY('add a visible team', 'other workspace'),
    NOBODY('add a hidden private team', 'project: team of the actor'),
    NOBODY('add a hidden private team', 'project: public team, actor not in it'),
    NOBODY('add a hidden private team', 'other workspace'),
  ],
  project_milestone: [
    // A milestone is seen where its project is seen and edited by whoever may edit the project (sees every team of it).
    row('view', true, true, true, true, 'project: team of the actor'),
    row('view', true, true, true, false, 'project: public team, actor not in it'),
    NOBODY('view', 'project: only a private team the actor is not in'),
    row('view', true, true, true, false, 'project: mixed, one team visible and one hidden'),
    NOBODY('view', 'other workspace'),
    row('edit', true, true, true, false, 'project: team of the actor'),
    row('edit', true, true, true, false, 'project: public team, actor not in it'),
    NOBODY('edit', 'project: only a private team the actor is not in'),
    NOBODY('edit', 'project: mixed, one team visible and one hidden'),
    NOBODY('edit', 'other workspace'),
  ],
  project_update: [
    row('view', true, true, true, true, 'project: team of the actor'),
    row('view', true, true, true, false, 'project: public team, actor not in it'),
    NOBODY('view', 'project: only a private team the actor is not in'),
    NOBODY('view', 'other workspace'),
    row('post', true, true, true, false, 'project: team of the actor'),
    NOBODY('post', 'project: mixed, one team visible and one hidden'),
    NOBODY('post', 'project: only a private team the actor is not in'),
    NOBODY('post', 'other workspace'),
    // Only the author edits, never a guest; not even an owner edits somebody else's update.
    row('edit own', true, true, true, false, 'project: team of the actor'),
    NOBODY('edit own', 'project: mixed, one team visible and one hidden'),
    NOBODY('edit own', 'project: only a private team the actor is not in'),
    NOBODY('edit own', 'other workspace'),
    NOBODY('edit other', 'project: team of the actor'),
    NOBODY('edit other', 'project: public team, actor not in it'),
    NOBODY('edit other', 'other workspace'),
    // The author deletes their own; an owner or admin who sees the project deletes any.
    row('delete own', true, true, true, true, 'project: team of the actor'),
    NOBODY('delete own', 'project: only a private team the actor is not in'),
    NOBODY('delete own', 'other workspace'),
    row('delete other', true, true, false, false, 'project: team of the actor'),
    row('delete other', true, true, false, false, 'project: public team, actor not in it'),
    NOBODY('delete other', 'project: only a private team the actor is not in'),
    NOBODY('delete other', 'other workspace'),
  ],
  initiative: [
    // Initiatives belong to the workspace, not to a team: a guest sees none, only an owner or admin creates one, and
    // an initiative is managed by an owner or admin or by its owner.
    row('view', true, true, true, false),
    row('create', true, true, false, false),
    row('manage', true, true, false, false),
    row('manage as its owner', true, true, true, false),
  ],
  triage: [
    // Working the triage queue of a team: anybody but a guest who sees the team.
    row('act', true, true, true, false, 'in team'),
    row('act', true, true, true, false, 'not in team, public'),
    NOBODY('act', 'not in team, private'),
    NOBODY('act', 'other workspace'),
  ],
  // Connected clients. A person manages their own rows, whatever their role (a guest too); an owner or admin
  // manages every member's rows of the workspace; nobody touches another workspace's.
  member_token: [
    row('list', true, true, true, true, 'own row'),
    row('list', true, true, false, false, "another member's row"),
    NOBODY('list', 'other workspace'),
    row('revoke', true, true, true, true, 'own row'),
    row('revoke', true, true, false, false, "another member's row"),
    NOBODY('revoke', 'other workspace'),
    // The list of every member's tokens: an owner or admin of the workspace asks for it; it has no target of its own.
    row('list every member', true, true, false, false),
  ],
  mcp_grant: [
    row('list', true, true, true, true, 'own row'),
    row('list', true, true, false, false, "another member's row"),
    NOBODY('list', 'other workspace'),
    row('revoke', true, true, true, true, 'own row'),
    row('revoke', true, true, false, false, "another member's row"),
    NOBODY('revoke', 'other workspace'),
  ],
  mcp_call: [
    row('list', true, true, true, true, 'own row'),
    row('list', true, true, false, false, "another member's row"),
    NOBODY('list', 'other workspace'),
  ],
  import: [
    // Bringing a workspace in from another tool (connect, dry run, import, finish the move): owner and admin. It acts on
    // the actor's own workspace, so it has no target and no row for another one. A service account is a guest.
    row('run', true, true, false, false),
  ],
};

// ---- fixtures, in memory ----

const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const OTHER_WORKSPACE = '00000000-0000-4000-8000-0000000000b2';
const TEAM = '10000000-0000-4000-8000-0000000000a1';
const SELF = '20000000-0000-4000-8000-0000000000a1';
const OTHER_MEMBER = '20000000-0000-4000-8000-0000000000a2';

const HIDDEN_TEAM = '10000000-0000-4000-8000-0000000000a2';
const NEW_TEAM = '10000000-0000-4000-8000-0000000000a3';

type Scenario = {
  actor: Actor;
  team: TeamAccess;
  /** The teams of a project, for the project relations; the one team of the scenario otherwise. */
  teams: TeamAccess[];
  handoff: HandoffAccess;
  notification: NotificationAccess;
  mcpRow: McpAccessRow;
};

/**
 * The actor is a member of TEAM only for `in team`, `project: team of the actor` and, adversarially, `other
 * workspace`. The project relations list the teams of a project: TEAM, and for the mixed one a private HIDDEN_TEAM.
 */
function scenario(role: Role, relation: Relation | undefined): Scenario {
  const actor: Actor = {
    workspaceId: WORKSPACE,
    memberId: SELF,
    role,
    teamIds: new Set(
      relation === 'in team' ||
        relation === 'other workspace' ||
        relation === 'project: team of the actor'
        ? [TEAM]
        : [],
    ),
  };
  const team: TeamAccess = {
    id: TEAM,
    workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
    private:
      relation === 'not in team, private' ||
      relation === 'project: only a private team the actor is not in',
  };
  const hidden: TeamAccess = { id: HIDDEN_TEAM, workspaceId: team.workspaceId, private: true };
  const teams =
    relation === 'project: mixed, one team visible and one hidden' ? [team, hidden] : [team];
  return {
    actor,
    team,
    teams,
    handoff: handoffFor(relation),
    notification: notificationFor(relation),
    mcpRow: mcpRowFor(relation),
  };
}

const THIRD_MEMBER = '20000000-0000-4000-8000-0000000000a3';

/** The handoff the actor (SELF) stands in `relation` to. For `other workspace` the actor is adversarially both parties. */
function handoffFor(relation: Relation | undefined): HandoffAccess {
  const open = { released: true, canceled: false };
  switch (relation) {
    case 'sender':
      return { workspaceId: WORKSPACE, senderId: SELF, recipientIds: [OTHER_MEMBER], ...open };
    case 'sender of an unreleased handoff':
      return {
        workspaceId: WORKSPACE,
        senderId: SELF,
        recipientIds: [OTHER_MEMBER],
        released: false,
        canceled: false,
      };
    case 'sender of a canceled handoff':
      return {
        workspaceId: WORKSPACE,
        senderId: SELF,
        recipientIds: [OTHER_MEMBER],
        released: true,
        canceled: true,
      };
    case 'recipient':
      return { workspaceId: WORKSPACE, senderId: OTHER_MEMBER, recipientIds: [SELF], ...open };
    case 'recipient of an unreleased handoff':
      return {
        workspaceId: WORKSPACE,
        senderId: OTHER_MEMBER,
        recipientIds: [SELF],
        released: false,
        canceled: false,
      };
    case 'recipient of a canceled handoff':
      return {
        workspaceId: WORKSPACE,
        senderId: OTHER_MEMBER,
        recipientIds: [SELF],
        released: true,
        canceled: true,
      };
    case 'other workspace':
      return { workspaceId: OTHER_WORKSPACE, senderId: SELF, recipientIds: [SELF], ...open };
    default:
      return {
        workspaceId: WORKSPACE,
        senderId: OTHER_MEMBER,
        recipientIds: [THIRD_MEMBER],
        ...open,
      };
  }
}

/** The token, connection or call row the actor (SELF) stands in `relation` to. */
function mcpRowFor(relation: Relation | undefined): McpAccessRow {
  switch (relation) {
    case 'own row':
      return { workspaceId: WORKSPACE, memberId: SELF };
    case 'other workspace':
      // Adversarially the row carries the actor's own member id: only the workspace keeps it closed.
      return { workspaceId: OTHER_WORKSPACE, memberId: SELF };
    default:
      return { workspaceId: WORKSPACE, memberId: OTHER_MEMBER };
  }
}

/** The notification the actor (SELF) stands in `relation` to: theirs, someone else's, or (adversarially) another workspace's. */
function notificationFor(relation: Relation | undefined): NotificationAccess {
  switch (relation) {
    case 'recipient':
      return { workspaceId: WORKSPACE, recipientId: SELF };
    case 'other workspace':
      return { workspaceId: OTHER_WORKSPACE, recipientId: SELF };
    default:
      return { workspaceId: WORKSPACE, recipientId: OTHER_MEMBER };
  }
}

/** A person the actor may send to, as the service describes them after asking `canSeeMember`. */
function sendTarget(
  s: Scenario,
  relation: Relation | undefined,
  over: {
    kind?: 'person' | 'service';
    deactivated?: boolean;
    id?: string;
    shareTeam?: boolean;
    recipientRole?: Role;
  } = {},
) {
  const workspaceId = relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE;
  const id = over.id ?? OTHER_MEMBER;
  const shared = over.shareTeam === false ? new Set<string>() : new Set([TEAM]);
  return {
    id,
    workspaceId,
    kind: over.kind ?? 'person',
    deactivated: over.deactivated ?? false,
    // Visibility is the caller's `canSeeMember` answer: a guest sees the person only when they share a team.
    visibleToActor: canSeeMember(
      { ...s.actor, teamIds: shared },
      { id, workspaceId, teamIds: new Set([TEAM]) },
    ),
    // And the other way round: a guest recipient must be able to see the sender.
    seesActor: canSeeMember(
      { workspaceId, memberId: id, role: over.recipientRole ?? 'member', teamIds: new Set([TEAM]) },
      { id: s.actor.memberId, workspaceId: s.actor.workspaceId, teamIds: shared },
    ),
  };
}

/** A team being added to a project: public and visible, or private with the actor not in it. */
const newTeam = (s: Scenario, hidden: boolean): TeamAccess => ({
  id: NEW_TEAM,
  workspaceId: s.team.workspaceId,
  private: hidden,
});

/** A member the actor is looking at or changing. */
function targetMember(role: Role, relation: Relation | undefined, over: { id?: string } = {}) {
  return {
    id: over.id ?? OTHER_MEMBER,
    workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
    role,
  };
}

type Evaluate = (s: Scenario, relation: Relation | undefined) => boolean;

const changeRole =
  (from: Role, to: Role): Evaluate =>
  (s, relation) =>
    canChangeMemberRole(s.actor, targetMember(from, relation), to);
const deactivate =
  (targetRole: Role): Evaluate =>
  (s, relation) =>
    canDeactivateMember(s.actor, targetMember(targetRole, relation));
/** Resend or revoke: an invite carrying `role`, in the actor's workspace or (adversarially) in another one. */
const manageInvite =
  (role: Role): Evaluate =>
  (s, relation) =>
    canManageInvite(s.actor, {
      workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
      role,
    });
/** An invite for a member role `member` for the address of a deactivated member who has the role `returning`. */
const inviteReturning =
  (returning: Role): Evaluate =>
  (s) =>
    canInvite(s.actor, 'member', returning);

/** How each row is asked of the real module. One evaluator per action name, keyed by object. */
const EVALUATORS: Record<ObjectType, Record<string, Evaluate>> = {
  member: {
    view: (s, relation) =>
      canSeeMember(s.actor, {
        id: OTHER_MEMBER,
        workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
        // Adversarial for another workspace: the target is listed in a team with the actor's team id.
        teamIds: new Set(relation === 'in team' || relation === 'other workspace' ? [TEAM] : []),
      }),
    'view email': (s) => canSeeMemberEmail(s.actor),
    'change role: member to guest': changeRole('member', 'guest'),
    'change role: guest to member': changeRole('guest', 'member'),
    'change role: member to admin': changeRole('member', 'admin'),
    'change role: admin to member': changeRole('admin', 'member'),
    'change role: admin to owner': changeRole('admin', 'owner'),
    'change role: owner to admin': changeRole('owner', 'admin'),
    'change role: own role': (s) =>
      canChangeMemberRole(
        s.actor,
        { id: SELF, workspaceId: WORKSPACE, role: s.actor.role },
        'member',
      ),
    'deactivate: member': deactivate('member'),
    'deactivate: guest': deactivate('guest'),
    'deactivate: admin': deactivate('admin'),
    'deactivate: owner': deactivate('owner'),
    'deactivate: self': (s) =>
      canDeactivateMember(s.actor, { id: SELF, workspaceId: WORKSPACE, role: s.actor.role }),
  },
  invite: {
    // Creating an invite needs the right to manage members and to grant the invited role.
    'create guest': (s) => canManageMembers(s.actor) && canGrantRole(s.actor, 'guest'),
    'create member': (s) => canManageMembers(s.actor) && canGrantRole(s.actor, 'member'),
    'create admin': (s) => canManageMembers(s.actor) && canGrantRole(s.actor, 'admin'),
    'create owner': (s) => canManageMembers(s.actor) && canGrantRole(s.actor, 'owner'),
    'create for a deactivated member': inviteReturning('member'),
    'create for a deactivated guest': inviteReturning('guest'),
    'create for a deactivated admin': inviteReturning('admin'),
    'create for a deactivated owner': inviteReturning('owner'),
    'resend a guest invite': manageInvite('guest'),
    'resend a member invite': manageInvite('member'),
    'resend an admin invite': manageInvite('admin'),
    'resend an owner invite': manageInvite('owner'),
    'revoke a guest invite': manageInvite('guest'),
    'revoke a member invite': manageInvite('member'),
    'revoke an admin invite': manageInvite('admin'),
    'revoke an owner invite': manageInvite('owner'),
  },
  team: {
    view: (s) => canSeeTeam(s.actor, s.team),
    create: (s) => canManageTeams(s.actor),
    // Editing a team needs the right to manage teams and to see the team being edited.
    update: (s) => canManageTeams(s.actor) && canSeeTeam(s.actor, s.team),
    'list private directory': (s) => canListPrivateTeams(s.actor),
  },
  team_membership: {
    'add or remove': (s) => canManageTeamMembership(s.actor, s.team),
    'add self': (s) => canAddSelfToTeam(s.actor, s.team),
  },
  issue: {
    view: (s) => canSeeTeam(s.actor, s.team),
    'edit own': (s) => canEditIssue(s.actor, s.team, { creatorId: SELF }),
    'edit other': (s) => canEditIssue(s.actor, s.team, { creatorId: OTHER_MEMBER }),
    create: (s) => canCreateIssue(s.actor, s.team),
  },
  label: {
    'manage workspace label': (s) => canManageLabels(s.actor, null),
    'manage team label': (s) => canManageLabels(s.actor, s.team),
  },
  workflow_state: {
    manage: (s) => canManageWorkflow(s.actor, s.team),
  },
  comment: {
    create: (s) => canComment(s.actor, s.team),
    'react or resolve': (s) => canComment(s.actor, s.team),
    'edit own': (s) => canEditComment(s.actor, s.team, { authorId: SELF }),
    'edit other': (s) => canEditComment(s.actor, s.team, { authorId: OTHER_MEMBER }),
    'delete own': (s) => canDeleteComment(s.actor, s.team, { authorId: SELF }),
    'delete other': (s) => canDeleteComment(s.actor, s.team, { authorId: OTHER_MEMBER }),
  },
  attachment: {
    add: (s) => canAttach(s.actor, s.team),
    'remove own': (s) => canRemoveAttachment(s.actor, s.team, { uploaderId: SELF }),
    'remove other': (s) => canRemoveAttachment(s.actor, s.team, { uploaderId: OTHER_MEMBER }),
  },
  document: {
    view: (s) => canReadDocuments(s.actor, s.team),
    edit: (s) => canEditDocuments(s.actor, s.team),
  },
  saved_view: {
    'see own personal': (s) => canSeeView(s.actor, s.team, { ownerId: SELF, shared: false }),
    'see own shared': (s) => canSeeView(s.actor, s.team, { ownerId: SELF, shared: true }),
    'see other personal': (s) =>
      canSeeView(s.actor, s.team, { ownerId: OTHER_MEMBER, shared: false }),
    'see other shared': (s) => canSeeView(s.actor, s.team, { ownerId: OTHER_MEMBER, shared: true }),
    'create personal': (s) => canCreateView(s.actor, s.team, false),
    'create shared': (s) => canCreateView(s.actor, s.team, true),
    'edit own personal': (s) => canEditView(s.actor, s.team, { ownerId: SELF, shared: false }),
    'edit own shared': (s) => canEditView(s.actor, s.team, { ownerId: SELF, shared: true }),
    'edit other personal': (s) =>
      canEditView(s.actor, s.team, { ownerId: OTHER_MEMBER, shared: false }),
    'edit other shared': (s) =>
      canEditView(s.actor, s.team, { ownerId: OTHER_MEMBER, shared: true }),
    'delete own': (s) => canDeleteView(s.actor, s.team, { ownerId: SELF, shared: false }),
    'delete own shared': (s) => canDeleteView(s.actor, s.team, { ownerId: SELF, shared: true }),
    'delete other personal': (s) =>
      canDeleteView(s.actor, s.team, { ownerId: OTHER_MEMBER, shared: false }),
    'delete other shared': (s) =>
      canDeleteView(s.actor, s.team, { ownerId: OTHER_MEMBER, shared: true }),
  },
  search_hit: {
    find: (s) => canSearchIssues(s.actor, s.team),
  },
  mention_candidate: {
    'be mentioned': (s) => canBeMentioned(s.actor, s.team),
  },
  issue_template: {
    use: (s) => canUseTemplates(s.actor, s.team),
    manage: (s) => canManageTemplates(s.actor, s.team),
  },
  service_account: {
    manage: (s) => canManageServiceAccounts(s.actor),
    'list a team on an account': (s) => canAssignTeamToServiceAccount(s.actor, s.team),
  },
  handoff: {
    read: (s) => canReadHandoff(s.actor, s.handoff),
    'send to a visible person': (s, relation) => canSendHandoff(s.actor, sendTarget(s, relation)),
    'send to a person who shares no team': (s, relation) =>
      canSendHandoff(s.actor, sendTarget(s, relation, { shareTeam: false })),
    'send to a guest who shares no team': (s, relation) =>
      canSendHandoff(
        s.actor,
        sendTarget(s, relation, { shareTeam: false, recipientRole: 'guest' }),
      ),
    'send to a guest who shares a team': (s, relation) =>
      canSendHandoff(s.actor, sendTarget(s, relation, { recipientRole: 'guest' })),
    'send to a service account': (s, relation) =>
      canSendHandoff(s.actor, sendTarget(s, relation, { kind: 'service' })),
    'send to a deactivated person': (s, relation) =>
      canSendHandoff(s.actor, sendTarget(s, relation, { deactivated: true })),
    'send to oneself': (s, relation) =>
      canSendHandoff(s.actor, sendTarget(s, relation, { id: SELF })),
    'set own status': (s) => canSetHandoffStatus(s.actor, s.handoff, SELF),
    "set someone else's status": (s) => canSetHandoffStatus(s.actor, s.handoff, OTHER_MEMBER),
    nudge: (s) => canManageHandoff(s.actor, s.handoff),
    cancel: (s) => canManageHandoff(s.actor, s.handoff),
    'see team load': (s) => canSeeTeamLoad(s.actor),
    'read a file': (s) => canReadHandoff(s.actor, s.handoff),
    'upload a file': (s) => canUploadHandoffFile(s.actor, { kind: 'person', deactivated: false }),
    'upload a file as a service account': (s) =>
      canUploadHandoffFile(s.actor, { kind: 'service', deactivated: false }),
    'upload a file as a deactivated person': (s) =>
      canUploadHandoffFile(s.actor, { kind: 'person', deactivated: true }),
  },
  notification: {
    read: (s) => canReadNotification(s.actor, s.notification),
    'mark read': (s) => canReadNotification(s.actor, s.notification),
    archive: (s) => canReadNotification(s.actor, s.notification),
    'see the subject': (s) => canSeeNotificationSubject(s.actor, s.team),
    'see a subject without a team': (s) => canSeeNotificationSubject(s.actor, null),
  },

  cycle: {
    view: (s) => canSeeCycle(s.actor, s.team),
    manage: (s) => canManageCycle(s.actor, s.team),
  },
  team_settings: {
    view: (s) => canSeeTeam(s.actor, s.team),
    edit: (s) => canConfigureTeamSettings(s.actor, s.team),
  },
  project: {
    view: (s) => canSeeProject(s.actor, s.teams),
    create: (s) => canCreateProject(s.actor, s.teams),
    edit: (s) => canEditProject(s.actor, s.teams),
    'add a visible team': (s) => canAddTeamToProject(s.actor, s.teams, newTeam(s, false)),
    'add a hidden private team': (s) => canAddTeamToProject(s.actor, s.teams, newTeam(s, true)),
  },
  project_milestone: {
    view: (s) => canSeeProject(s.actor, s.teams),
    edit: (s) => canEditProject(s.actor, s.teams),
  },
  project_update: {
    view: (s) => canSeeProject(s.actor, s.teams),
    post: (s) => canPostProjectUpdate(s.actor, s.teams),
    'edit own': (s) => canEditProjectUpdate(s.actor, s.teams, { authorId: SELF }),
    'edit other': (s) => canEditProjectUpdate(s.actor, s.teams, { authorId: OTHER_MEMBER }),
    'delete own': (s) => canDeleteProjectUpdate(s.actor, s.teams, { authorId: SELF }),
    'delete other': (s) => canDeleteProjectUpdate(s.actor, s.teams, { authorId: OTHER_MEMBER }),
  },
  initiative: {
    view: (s) => canSeeInitiative(s.actor),
    create: (s) => canCreateInitiative(s.actor),
    manage: (s) => canManageInitiative(s.actor, { ownerId: OTHER_MEMBER }),
    'manage as its owner': (s) => canManageInitiative(s.actor, { ownerId: SELF }),
  },
  triage: {
    act: (s) => canTriage(s.actor, s.team),
  },
  member_token: {
    list: (s) => canManageMemberToken(s.actor, s.mcpRow),
    revoke: (s) => canManageMemberToken(s.actor, s.mcpRow),
    'list every member': (s) => canSeeAllMcpAccess(s.actor),
  },
  mcp_grant: {
    list: (s) => canManageMcpGrant(s.actor, s.mcpRow),
    revoke: (s) => canManageMcpGrant(s.actor, s.mcpRow),
  },
  mcp_call: {
    list: (s) => canSeeMcpCalls(s.actor, s.mcpRow),
  },
  import: {
    run: (s) => canRunImport(s.actor),
  },
};

/**
 * Actions decided on the actor's role alone: they act inside the actor's own workspace and have no target that
 * could live in another one, so they have no `other workspace` row.
 */
const ROLE_ONLY = new Set([
  'member: view email',
  'member: change role: own role',
  'member: deactivate: self',
  'invite: create guest',
  'invite: create member',
  'invite: create admin',
  'invite: create owner',
  'invite: create for a deactivated member',
  'invite: create for a deactivated guest',
  'invite: create for a deactivated admin',
  'invite: create for a deactivated owner',
  'team: create',
  'team: list private directory',
  'label: manage workspace label',
  'service_account: manage',
  'handoff: see team load',
  'handoff: upload a file',
  'handoff: upload a file as a service account',
  'handoff: upload a file as a deactivated person',
  'notification: see a subject without a team',
  'member_token: list every member',
  'import: run',
  // Initiatives are workspace-wide and the service reads them by workspace: no team or project to be in another one.
  'initiative: view',
  'initiative: create',
  'initiative: manage',
  'initiative: manage as its owner',
]);

const keyOf = (r: MatrixRow) => `${r.action} [${r.relation ?? '-'}]`;
const CASES = OBJECT_TYPES.flatMap((object) =>
  MATRIX[object].flatMap((r) =>
    ROLES.map((role) => ({ object, r, role, expected: r.roles[role] })),
  ),
);

describe('permission matrix: expected answers against the real module', () => {
  it.each(CASES.map((c) => [`${c.object}: ${keyOf(c.r)} as ${c.role}`, c] as const))(
    '%s',
    (_name, { object, r, role, expected }) => {
      const evaluate = EVALUATORS[object][r.action];
      if (!evaluate) throw new Error(`no evaluator for ${object}: ${r.action}`);

      expect(evaluate(scenario(role, r.relation), r.relation)).toBe(expected);
    },
  );
});

describe('permission matrix: completeness', () => {
  it('OBJECT_TYPES has no duplicate and every row action is unique per object', () => {
    expect(new Set(OBJECT_TYPES).size).toBe(OBJECT_TYPES.length);
    for (const object of OBJECT_TYPES) {
      const keys = MATRIX[object].map(keyOf);
      expect(new Set(keys).size, `${object} has a duplicate row`).toBe(keys.length);
    }
  });

  it('every object has at least one row', () => {
    for (const object of OBJECT_TYPES) {
      expect(MATRIX[object].length, `${object} has no matrix rows`).toBeGreaterThan(0);
    }
  });

  it('the matrix has no object that OBJECT_TYPES does not know', () => {
    expect(Object.keys(MATRIX).sort()).toEqual([...OBJECT_TYPES].sort());
    expect(Object.keys(EVALUATORS).sort()).toEqual([...OBJECT_TYPES].sort());
  });

  it('every row names all four roles', () => {
    for (const object of OBJECT_TYPES) {
      for (const r of MATRIX[object]) {
        expect(Object.keys(r.roles).sort(), `${object}: ${keyOf(r)}`).toEqual([...ROLES].sort());
      }
    }
  });

  it('every row has an evaluator and every evaluator has a row', () => {
    for (const object of OBJECT_TYPES) {
      const actions = new Set(MATRIX[object].map((r) => r.action));
      expect([...actions].sort(), object).toEqual(Object.keys(EVALUATORS[object]).sort());
    }
  });

  it('every action with a target has an `other workspace` row', () => {
    for (const object of OBJECT_TYPES) {
      for (const action of new Set(MATRIX[object].map((r) => r.action))) {
        if (ROLE_ONLY.has(`${object}: ${action}`)) continue;
        const hasOtherWorkspace = MATRIX[object].some(
          (r) => r.action === action && r.relation === 'other workspace',
        );
        expect(hasOtherWorkspace, `${object}: ${action} lacks an "other workspace" row`).toBe(true);
      }
    }
  });
});

describe('permission matrix: another workspace is closed to everybody', () => {
  // Independent of the rows above: every evaluator, every role, with the target in another workspace.
  const CROSS = OBJECT_TYPES.flatMap((object) =>
    Object.keys(EVALUATORS[object]).flatMap((action) =>
      ROLES.map((role) => [`${object}: ${action} as ${role}`, object, action, role] as const),
    ),
  );

  it.each(CROSS)('%s', (_name, object, action, role) => {
    const evaluate = EVALUATORS[object][action];
    if (!evaluate) throw new Error(`no evaluator for ${object}: ${action}`);
    if (ROLE_ONLY.has(`${object}: ${action}`)) return;

    expect(evaluate(scenario(role, 'other workspace'), 'other workspace')).toBe(false);
  });
});

// ---- the same rules over HTTP ----
// One row per endpoint case (test/endpoints.ts): the status each role gets from the running app, written out by hand
// from the spec. Never read from `minRole`, from the permission module or from what the server answers.
// 200 is a success, 201 a created team or invite, 202 a resent invite. A refusal is 403 `forbidden` where the actor
// sees the object but may not do this, and 404 `not_found` where the object is invisible to the actor: a private
// team they are not in, any team a guest is not in. A session of another workspace is 401 and an id of another
// workspace is 404 for every role: see test/cross-workspace.test.ts.
//
// The fixture's private team (OPS) has the owner and the member in it, not the admin and not the guest. The public
// team "with the owner only" has the owner in it: the admin and the member see it, the guest does not.

const HTTP_ROWS: HttpRow[] = [
  // Members: owners and admins list and administer people; an admin moves people between member and guest and
  // deactivates or reactivates members and guests only; only an owner touches admins and owners; nobody changes
  // their own role or deactivates themselves; everybody edits their own profile.
  http('members: list', 200, 200, 403, 403),
  http('members: change role, member to guest', 200, 200, 403, 403),
  http('members: change role, member to admin', 200, 403, 403, 403),
  http('members: change role, admin to member', 200, 403, 403, 403),
  http('members: change own role', 403, 403, 403, 403),
  http('members: deactivate a member', 200, 200, 403, 403),
  http('members: deactivate an admin', 200, 403, 403, 403),
  http('members: deactivate oneself', 403, 403, 403, 403),
  http('members: reactivate a member', 200, 200, 403, 403),
  http('members: reactivate an admin', 200, 403, 403, 403),
  http('profile: edit own profile', 200, 200, 200, 200),

  // Service accounts: owners and admins list, make and change them and their tokens. A private team is listed on an
  // account only by someone who sees it: an admin who is not in it gets 404, as for editing the team.
  http('service accounts: list', 200, 200, 403, 403),
  http('service accounts: create', 201, 201, 403, 403),
  http('service accounts: create (private team)', 201, 404, 403, 403),
  http('service accounts: change teams', 200, 200, 403, 403),
  http('service accounts: make a token', 201, 201, 403, 403),
  http('service accounts: revoke a token', 200, 200, 403, 403),
  http('service accounts: deactivate', 200, 200, 403, 403),

  // Teams: owners and admins create teams and edit the teams they can see; a member sees a team they are in or a
  // public one but may not manage it; a guest sees only the teams they are in. An owner or admin may add
  // themselves to a private team they cannot see (and nobody else may be added to it by them).
  http('teams: create', 201, 201, 403, 403),
  http('teams: rename (public team)', 200, 200, 403, 403),
  http('teams: add a member (public team)', 200, 200, 403, 403),
  http('teams: remove a member (public team)', 200, 200, 403, 403),
  http('teams: rename (private team)', 200, 404, 403, 404),
  http('teams: add a member (private team)', 200, 404, 403, 404),
  http('teams: remove a member (private team)', 200, 404, 403, 404),
  http('teams: rename (public team with the owner only)', 200, 200, 403, 404),
  http('teams: add a member (public team with the owner only)', 200, 200, 403, 404),
  // The planning settings of a team: everybody who sees the team reads them; an owner or admin who sees it changes them.
  http('team settings: read (public team)', 200, 200, 200, 200),
  http('team settings: read (private team)', 200, 404, 200, 404),
  http('team settings: read (public team with the owner only)', 200, 200, 200, 404),
  http('team settings: change (public team)', 200, 200, 403, 403),
  http('team settings: change (private team)', 200, 404, 403, 404),
  http('team settings: change (public team with the owner only)', 200, 200, 403, 404),
  http('teams: remove a member (public team with the owner only)', 200, 200, 403, 404),
  http('teams: add oneself (private team)', 200, 200, 403, 404),
  http('teams: private team directory', 200, 200, 403, 403),

  // Invites: owners and admins; an admin hands out the roles member and guest only, and may not invite into a
  // private team they cannot see (404: the team does not exist for them).
  http('invites: list', 200, 200, 403, 403),
  http('invites: create (member role)', 201, 201, 403, 403),
  http('invites: create (guest role, into a public team)', 201, 201, 403, 403),
  http('invites: create (admin role)', 201, 403, 403, 403),
  http('invites: create (member role, into a private team)', 201, 404, 403, 403),
  http('invites: resend (member role)', 202, 202, 403, 403),
  http('invites: resend (admin role)', 202, 403, 403, 403),
  http('invites: revoke (member role)', 200, 200, 403, 403),
  http('invites: revoke (admin role)', 200, 403, 403, 403),

  // Issues follow their team, for every role.
  http('issues: list', 200, 200, 200, 200),
  http('issues: update (public team)', 200, 200, 200, 403),
  http('issues: update (private team)', 200, 404, 200, 404),
  http('issues: update (public team with the owner only)', 200, 200, 200, 404),
  http('issues: archive (public team)', 200, 200, 200, 403),
  http('issues: archive (private team)', 200, 404, 200, 404),
  http('issues: archive (public team with the owner only)', 200, 200, 200, 404),
  http('issues: unarchive (public team)', 200, 200, 200, 403),
  http('issues: unarchive (private team)', 200, 404, 200, 404),
  http('issues: unarchive (public team with the owner only)', 200, 200, 200, 404),
  http('issues: create (public team)', 201, 201, 201, 201),
  http('issues: create (private team)', 201, 404, 201, 404),
  http('issues: create (public team with the owner only)', 201, 201, 201, 404),

  // Search finds an issue only in a team the person sees: across all of them it answers for everybody, and a team that
  // is not theirs is the same 404 as an unknown one (an owner or admin outside a private team included).
  http('search: all teams', 200, 200, 200, 200),
  http('search: public team', 200, 200, 200, 200),
  http('search: private team', 200, 404, 200, 404),
  http('search: public team with the owner only', 200, 200, 200, 404),

  // Mention candidates follow the team: whoever sees it asks, and a team that is not theirs is the same 404 as an unknown one.
  http('mentions: public team', 200, 200, 200, 200),
  http('mentions: private team', 200, 404, 200, 404),
  http('mentions: public team with the owner only', 200, 200, 200, 404),

  // Relations, subscribers and links follow the issue's team: the same visibility, and a guest may also use them.
  http('issues: list relations (public team)', 200, 200, 200, 200),
  http('issues: add relation (public team)', 201, 201, 201, 403),
  http('issues: remove relation (public team)', 200, 200, 200, 403),
  http('issues: subscribe (public team)', 200, 200, 200, 200),
  http('issues: unsubscribe (public team)', 200, 200, 200, 200),
  http('issues: add link (public team)', 201, 201, 201, 403),
  http('issues: remove link (public team)', 200, 200, 200, 403),
  http('issues: list relations (private team)', 200, 404, 200, 404),
  http('issues: add relation (private team)', 201, 404, 201, 404),
  http('issues: remove relation (private team)', 200, 404, 200, 404),
  http('issues: subscribe (private team)', 200, 404, 200, 404),
  http('issues: unsubscribe (private team)', 200, 404, 200, 404),
  http('issues: add link (private team)', 201, 404, 201, 404),
  http('issues: remove link (private team)', 200, 404, 200, 404),
  http('issues: list relations (public team with the owner only)', 200, 200, 200, 404),
  http('issues: add relation (public team with the owner only)', 201, 201, 201, 404),
  http('issues: remove relation (public team with the owner only)', 200, 200, 200, 404),
  http('issues: subscribe (public team with the owner only)', 200, 200, 200, 404),
  http('issues: unsubscribe (public team with the owner only)', 200, 200, 200, 404),
  http('issues: add link (public team with the owner only)', 201, 201, 201, 404),
  http('issues: remove link (public team with the owner only)', 200, 200, 200, 404),
  // Another person as a subscriber is an edit of the issue; a guest gets 403 on an issue a member created.
  http('issues: add subscriber (public team)', 200, 200, 200, 403),
  http('issues: remove subscriber (public team)', 200, 200, 200, 403),
  // The same writes on an issue the caller created themself: every role that sees the team does them.
  http('issues: update (own issue)', 200, 200, 200, 200),
  http('issues: archive (own issue)', 200, 200, 200, 200),
  http('issues: unarchive (own issue)', 200, 200, 200, 200),
  http('issues: add relation (own issue)', 201, 201, 201, 201),
  http('issues: remove relation (own issue)', 200, 200, 200, 200),
  http('issues: add link (own issue)', 201, 201, 201, 201),
  http('issues: remove link (own issue)', 200, 200, 200, 200),
  http('issues: add subscriber (own issue)', 200, 200, 200, 200),
  http('issues: remove subscriber (own issue)', 200, 200, 200, 200),

  // Comments follow the issue's team, for every role. The author edits their own comment (nobody edits another
  // person's, the owner included: 403); the author deletes their own comment and an owner or admin anybody's.
  http('comments: list (public team)', 200, 200, 200, 200),
  http('comments: create (public team)', 201, 201, 201, 201),
  http('comments: list (private team)', 200, 404, 200, 404),
  http('comments: create (private team)', 201, 404, 201, 404),
  http('comments: list (public team with the owner only)', 200, 200, 200, 404),
  http('comments: create (public team with the owner only)', 201, 201, 201, 404),
  http('comments: edit own (public team)', 200, 200, 200, 200),
  http("comments: edit other's (public team)", 403, 403, 403, 403),
  http('comments: delete own (public team)', 200, 200, 200, 200),
  http("comments: delete other's (public team)", 200, 200, 403, 403),
  http('comments: resolve (public team)', 200, 200, 200, 200),
  http('comments: unresolve (public team)', 200, 200, 200, 200),
  http('comments: react (public team)', 200, 200, 200, 200),
  http('comments: unreact (public team)', 200, 200, 200, 200),
  http('comments: history (public team)', 200, 200, 200, 200),

  // Attachments follow the issue's team, for every role (a guest attaches in the teams they belong to). The uploader
  // removes their own file; anybody but a guest removes another person's. A file is read through a redirect (302) to a
  // signed URL, minted only for somebody who sees the team.
  http('attachments: init (public team)', 201, 201, 201, 201),
  http('attachments: list (public team)', 200, 200, 200, 200),
  http('attachments: complete (public team)', 200, 200, 200, 200),
  http('attachments: read (public team)', 302, 302, 302, 302),
  http('attachments: remove (public team)', 200, 200, 200, 200),
  http('attachments: init (private team)', 201, 404, 201, 404),
  http('attachments: list (private team)', 200, 404, 200, 404),
  http('attachments: complete (private team)', 200, 404, 200, 404),
  http('attachments: read (private team)', 302, 404, 302, 404),
  http('attachments: remove (private team)', 200, 404, 200, 404),
  http('attachments: init (public team with the owner only)', 201, 201, 201, 404),
  http('attachments: list (public team with the owner only)', 200, 200, 200, 404),
  http('attachments: complete (public team with the owner only)', 200, 200, 200, 404),
  http('attachments: read (public team with the owner only)', 302, 302, 302, 404),
  http('attachments: remove (public team with the owner only)', 200, 200, 200, 404),
  http("attachments: remove other's (public team)", 200, 200, 200, 403),

  // Team documents follow the team: everybody who sees it reads them; anybody but a guest creates, edits and archives
  // them (a guest in the team gets 403).
  http('documents: list (public team)', 200, 200, 200, 200),
  http('documents: create (public team)', 201, 201, 201, 403),
  http('documents: get (public team)', 200, 200, 200, 200),
  http('documents: update (public team)', 200, 200, 200, 403),
  http('documents: archive (public team)', 200, 200, 200, 403),
  http('documents: unarchive (public team)', 200, 200, 200, 403),
  http('documents: revisions (public team)', 200, 200, 200, 200),
  http('documents: list (private team)', 200, 404, 200, 404),
  http('documents: create (private team)', 201, 404, 201, 404),
  http('documents: get (private team)', 200, 404, 200, 404),
  http('documents: update (private team)', 200, 404, 200, 404),
  http('documents: archive (private team)', 200, 404, 200, 404),
  http('documents: unarchive (private team)', 200, 404, 200, 404),
  http('documents: revisions (private team)', 200, 404, 200, 404),
  http('documents: list (public team with the owner only)', 200, 200, 200, 404),
  http('documents: create (public team with the owner only)', 201, 201, 201, 404),
  http('documents: get (public team with the owner only)', 200, 200, 200, 404),
  http('documents: update (public team with the owner only)', 200, 200, 200, 404),
  http('documents: archive (public team with the owner only)', 200, 200, 200, 404),
  http('documents: unarchive (public team with the owner only)', 200, 200, 200, 404),
  http('documents: revisions (public team with the owner only)', 200, 200, 200, 404),

  // Sync shapes: every role reads the team list and the member list (filtered by the server); a team's own shapes
  // follow the visibility of the team.
  // Labels: the workspace's are for owners and admins; a team's for anybody but a guest who sees the team. Everybody
  // reads. Workflow states: owners and admins, for the teams they can see; everybody who sees the team reads them.
  http('labels: list', 200, 200, 200, 200),
  http('labels: create (workspace)', 201, 201, 403, 403),
  http('labels: update (workspace)', 200, 200, 403, 403),
  http('labels: archive (workspace)', 200, 200, 403, 403),
  http('labels: create (public team)', 201, 201, 201, 403),
  http('labels: update (public team)', 200, 200, 200, 403),
  http('labels: archive (public team)', 200, 200, 200, 403),
  http('labels: create (private team)', 201, 404, 201, 404),
  http('labels: update (private team)', 200, 404, 200, 404),
  http('labels: archive (private team)', 200, 404, 200, 404),
  http('labels: create (public team with the owner only)', 201, 201, 201, 404),
  http('labels: update (public team with the owner only)', 200, 200, 200, 404),
  http('labels: archive (public team with the owner only)', 200, 200, 200, 404),
  http('workflow states: list (public team)', 200, 200, 200, 200),
  http('workflow states: create (public team)', 201, 201, 403, 403),
  http('workflow states: update (public team)', 200, 200, 403, 403),
  http('workflow states: archive (public team)', 200, 200, 403, 403),
  http('workflow states: list (private team)', 200, 404, 200, 404),
  http('workflow states: create (private team)', 201, 404, 403, 404),
  http('workflow states: update (private team)', 200, 404, 403, 404),
  http('workflow states: archive (private team)', 200, 404, 403, 404),
  http('workflow states: list (public team with the owner only)', 200, 200, 200, 404),
  http('workflow states: create (public team with the owner only)', 201, 201, 403, 404),
  http('workflow states: update (public team with the owner only)', 200, 200, 403, 404),
  http('workflow states: archive (public team with the owner only)', 200, 200, 403, 404),

  // Saved views: everybody who sees a team keeps personal views there (a guest in their own team too); a shared view is
  // made by anybody but a guest. Nobody reaches the personal view of another person (404, an owner included). The
  // owner of a view edits and deletes it; for the shared view of another person that takes an owner or admin.
  http('views: list', 200, 200, 200, 200),
  http('views: create personal (public team)', 201, 201, 201, 201),
  http('views: create personal (private team)', 201, 404, 201, 404),
  http('views: create personal (public team with the owner only)', 201, 201, 201, 404),
  http('views: create shared (public team)', 201, 201, 201, 403),
  http('views: create shared (private team)', 201, 404, 201, 404),
  http('views: update own personal view', 200, 200, 200, 200),
  http("views: update another person's shared view", 200, 200, 403, 403),
  http("views: update another person's shared view (private team)", 200, 404, 403, 404),
  http("views: update another person's personal view", 404, 404, 404, 404),
  http('views: delete own personal view', 200, 200, 200, 200),
  http("views: delete another person's shared view", 200, 200, 403, 403),
  http("views: delete another person's shared view (private team)", 200, 404, 403, 404),
  http("views: delete another person's personal view", 404, 404, 404, 404),

  // Issue templates: everybody who sees the team reads them (a guest too); owners and admins who see the team write them.
  // A member or guest who sees the team may not (403); a team they cannot see is 404.
  http('templates: list', 200, 200, 200, 200),
  http('templates: list (public team)', 200, 200, 200, 200),
  http('templates: list (private team)', 200, 404, 200, 404),
  http('templates: list (public team with the owner only)', 200, 200, 200, 404),
  http('templates: create (public team)', 201, 201, 403, 403),
  http('templates: create (private team)', 201, 404, 403, 404),
  http('templates: create (public team with the owner only)', 201, 201, 403, 404),
  http('templates: update (public team)', 200, 200, 403, 403),
  http('templates: update (private team)', 200, 404, 403, 404),
  http('templates: update (public team with the owner only)', 200, 200, 403, 404),
  http('templates: delete (public team)', 200, 200, 403, 403),
  http('templates: delete (private team)', 200, 404, 403, 404),
  http('templates: delete (public team with the owner only)', 200, 200, 403, 404),

  http('sync: teams', 200, 200, 200, 200),
  http('sync: members', 200, 200, 200, 200),
  http('sync: own team memberships', 200, 200, 200, 200),
  http('sync: my issues', 200, 200, 200, 200),
  http('sync: issues (public team)', 200, 200, 200, 200),
  http('sync: workflow states (public team)', 200, 200, 200, 200),
  http('sync: team members (public team)', 200, 200, 200, 200),
  http('sync: issues (private team)', 200, 404, 200, 404),
  http('sync: workflow states (private team)', 200, 404, 200, 404),
  http('sync: team members (private team)', 200, 404, 200, 404),
  http('sync: issues (public team with the owner only)', 200, 200, 200, 404),
  http('sync: workflow states (public team with the owner only)', 200, 200, 200, 404),
  http('sync: team members (public team with the owner only)', 200, 200, 200, 404),

  // The issue model's shapes: the workspace's labels are read by everybody; the rest follows the visibility of the team.
  http('sync: workspace labels', 200, 200, 200, 200),
  http('sync: labels (public team)', 200, 200, 200, 200),
  http('sync: issue labels (public team)', 200, 200, 200, 200),
  http('sync: issue subscribers (public team)', 200, 200, 200, 200),
  http('sync: issue links (public team)', 200, 200, 200, 200),
  http('sync: issue relations (public team)', 200, 200, 200, 200),
  http('sync: cycles (public team)', 200, 200, 200, 200),
  http('sync: issue detail (public team)', 200, 200, 200, 200),
  http('sync: issue activity (public team)', 200, 200, 200, 200),
  http('sync: issue comments (public team)', 200, 200, 200, 200),
  http('sync: issue attachments (public team)', 200, 200, 200, 200),
  http('sync: team documents (public team)', 200, 200, 200, 200),
  http('sync: document content (public team)', 200, 200, 200, 200),
  http('sync: labels (private team)', 200, 404, 200, 404),
  http('sync: issue labels (private team)', 200, 404, 200, 404),
  http('sync: issue subscribers (private team)', 200, 404, 200, 404),
  http('sync: issue links (private team)', 200, 404, 200, 404),
  http('sync: issue relations (private team)', 200, 404, 200, 404),
  http('sync: cycles (private team)', 200, 404, 200, 404),
  http('sync: issue detail (private team)', 200, 404, 200, 404),
  http('sync: issue activity (private team)', 200, 404, 200, 404),
  http('sync: issue comments (private team)', 200, 404, 200, 404),
  http('sync: issue attachments (private team)', 200, 404, 200, 404),
  http('sync: team documents (private team)', 200, 404, 200, 404),
  http('sync: document content (private team)', 200, 404, 200, 404),
  http('sync: labels (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue labels (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue subscribers (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue links (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue relations (public team with the owner only)', 200, 200, 200, 404),
  http('sync: cycles (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue detail (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue activity (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue comments (public team with the owner only)', 200, 200, 200, 404),
  http('sync: issue attachments (public team with the owner only)', 200, 200, 200, 404),
  http('sync: team documents (public team with the owner only)', 200, 200, 200, 404),
  http('sync: document content (public team with the owner only)', 200, 200, 200, 404),

  // Handoffs: private to the sender and the recipients whatever the role. A guest sends and receives like anybody; a
  // call by the wrong party, or by a stranger, is 404 for every role (the owner and the admin included).
  // Connected clients: a person lists, makes and revokes their own tokens, whatever the role; an owner or admin
  // also lists every member's and revokes any member's. Somebody else's token is 404 for the others, never 403. Revoking
  // answers 204.
  http('mcp access: list', 200, 200, 200, 200),
  http('mcp access: list every member', 200, 200, 403, 403),
  http("mcp access: list one member's", 200, 200, 404, 404),
  http('mcp calls: list (own history)', 200, 200, 200, 200),
  http('mcp tokens: make a token', 201, 201, 201, 201),
  http('mcp tokens: revoke (own)', 204, 204, 204, 204),
  http("mcp tokens: revoke (another member's)", 204, 204, 404, 404),
  http('mcp connections: revoke (own)', 204, 204, 204, 204),
  http("mcp connections: revoke (another member's)", 204, 204, 404, 404),
  http('mcp status', 200, 200, 200, 200),
  http('notifications: list', 200, 200, 200, 200),
  http('notifications: count', 200, 200, 200, 200),
  http('notifications: mark read', 200, 200, 200, 200),
  http('notifications: archive', 200, 200, 200, 200),
  http('notifications: preferences', 200, 200, 200, 200),
  http('notifications: save preferences', 200, 200, 200, 200),
  http('handoffs: send', 201, 201, 201, 201),
  http('handoffs: inbox', 200, 200, 200, 200),
  http('handoffs: sent', 200, 200, 200, 200),
  http('handoffs: get (as sender)', 200, 200, 200, 200),
  http('handoffs: get (as recipient)', 200, 200, 200, 200),
  http('handoffs: get (not a party)', 404, 404, 404, 404),
  http('handoffs: take (as sender)', 200, 200, 200, 200),
  http('handoffs: take (as recipient)', 200, 200, 200, 200),
  http('handoffs: take (not a party)', 404, 404, 404, 404),
  http('handoffs: thread (as sender)', 200, 200, 200, 200),
  http('handoffs: thread (as recipient)', 200, 200, 200, 200),
  http('handoffs: thread (not a party)', 404, 404, 404, 404),
  http('handoffs: status (as recipient)', 200, 200, 200, 200),
  http('handoffs: status (as sender, not allowed)', 404, 404, 404, 404),
  http('handoffs: status (not a party)', 404, 404, 404, 404),
  http('handoffs: nudge (as sender)', 200, 200, 200, 200),
  http('handoffs: nudge (as recipient, not allowed)', 404, 404, 404, 404),
  http('handoffs: nudge (not a party)', 404, 404, 404, 404),
  http('handoffs: cancel (as sender)', 200, 200, 200, 200),
  http('handoffs: cancel (as recipient, not allowed)', 404, 404, 404, 404),
  http('handoffs: cancel (not a party)', 404, 404, 404, 404),
  http('handoffs: close for (as sender)', 200, 200, 200, 200),
  http('handoffs: close for (as recipient, not allowed)', 404, 404, 404, 404),
  http('handoffs: close for (not a party)', 404, 404, 404, 404),
  http('handoffs: undo send (as sender)', 200, 200, 200, 200),
  http('handoffs: undo send (as recipient, not allowed)', 404, 404, 404, 404),
  http('handoffs: undo send (not a party)', 404, 404, 404, 404),
  // The views over people and handoffs: the team list is open to every role (a guest gets fewer people), the team load
  // and the report to everybody but a guest, who is refused.
  http('handoff views: team list', 200, 200, 200, 200),
  http('handoff views: team load', 200, 200, 200, 403),
  http('handoff views: report', 200, 200, 200, 403),
  ...HANDOFF_FILE_HTTP_ROWS,
  ...CYCLE_HTTP_ROWS,
  ...PROJECT_HTTP_ROWS,
  ...TRIAGE_HTTP_ROWS,
  ...IMPORT_HTTP_ROWS,
];

describe('permission matrix over HTTP: completeness', () => {
  it('every endpoint case has a row', () => {
    const rows = new Set(HTTP_ROWS.map((r) => r.endpoint));
    const missing = ENDPOINTS.map((c) => c.name).filter((name) => !rows.has(name));
    expect(missing, 'endpoint cases without a row').toEqual([]);
  });

  it('every row belongs to an endpoint case', () => {
    const cases = new Set(ENDPOINTS.map((c) => c.name));
    const stale = HTTP_ROWS.map((r) => r.endpoint).filter((name) => !cases.has(name));
    expect(stale, 'rows without an endpoint case').toEqual([]);
  });

  it('there is one row per case and every row names all four roles with a status', () => {
    const names = HTTP_ROWS.map((r) => r.endpoint);
    expect(new Set(names).size).toBe(names.length);
    for (const r of HTTP_ROWS) {
      expect(Object.keys(r.status).sort(), r.endpoint).toEqual([...ROLES].sort());
      for (const role of ROLES) {
        expect([200, 201, 202, 204, 302, 403, 404], `${r.endpoint} as ${role}`).toContain(
          r.status[role],
        );
      }
    }
  });
});

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[matrix.test] SKIPPED the HTTP rows of the permission matrix: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)(
  'permission matrix over HTTP: the running app answers what the rows say',
  () => {
    const getDb = useSharedDatabase();
    let world: World;
    beforeAll(async () => {
      world = await createWorld(getDb());
    });

    for (const row of HTTP_ROWS) {
      for (const role of ROLES) {
        it(`${row.endpoint} as ${role}: ${row.status[role]}`, async () => {
          const endpoint = ENDPOINTS.find((c) => c.name === row.endpoint);
          if (!endpoint) throw new Error(`no endpoint case named "${row.endpoint}"`);

          const attempt = await world.attempt(world.a, role, endpoint);
          const res = await world.send(endpoint, attempt.ids, attempt.cookie);

          expect(res.status, `${res.status} ${res.error ?? ''}`).toBe(row.status[role]);
        });
      }
    }
  },
);
