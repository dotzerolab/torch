// Who may see and edit what (spec §6). One module, used by the server for every decision (shape filters,
// mutations) and by the web only to hide what the server would refuse anyway.
// No Node imports: this file reaches the browser bundle.
//
// Rules in one place:
// - owner: everything an admin can, plus granting and removing the admin and owner roles;
// - admin: invites, deactivates and reactivates members and guests, moves people between member and guest,
//   creates and edits teams, manages the people of the teams they can see, and may add themselves to any team
//   (a private team included, audited) because a private team could otherwise be lost for good;
// - member: everything inside the teams they see;
// - guest: only the teams they belong to, and only the people who share a team with them, never emails; they
//   create issues and edit only the ones they created, every other issue of their teams they read and comment on.
// - service account: a guest member that can never sign in (kind `service`); only an owner or admin makes one
//   and lists teams on it, and its token changes only the issues its account created;
// Nobody changes their own role or deactivates themselves, and the workspace always keeps one active owner
// (a rule about counts: the service reads the count under a lock and asks `wouldLeaveNoOwner`).
export type Role = 'owner' | 'admin' | 'member' | 'guest';

/** Every kind of object a permission decision is about. The matrix test needs rows for each one. */
export const OBJECT_TYPES = [
  'member',
  'invite',
  'team',
  'team_membership',
  'issue',
  'label',
  'workflow_state',
  'comment',
  'attachment',
  'document',
  'saved_view',
  'search_hit',
  'mention_candidate',
  'issue_template',
  'service_account',
  'handoff',
  'notification',
  'cycle',
  'team_settings',
  'project',
  'project_milestone',
  'project_update',
  'initiative',
  'triage',
  'member_token',
  'mcp_grant',
  'mcp_call',
  'import',
] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];

export type Actor = {
  workspaceId: string;
  memberId: string;
  role: Role;
  teamIds: ReadonlySet<string>;
};

export type TeamAccess = { id: string; workspaceId: string; private: boolean };

/**
 * A team of another workspace is never visible. A guest sees only the teams they belong to. Everyone else
 * sees public teams and the private teams they belong to: a private team is visible only to its members,
 * whatever the role. An owner or admin who is not in a private team can list it in the management directory
 * (`canListPrivateTeams`) and add themselves (`canAddSelfToTeam`); until they have joined it stays invisible.
 */
export function canSeeTeam(actor: Actor, team: TeamAccess): boolean {
  if (actor.workspaceId !== team.workspaceId) return false;
  if (actor.teamIds.has(team.id)) return true;
  return actor.role !== 'guest' && !team.private;
}

/**
 * A guest edits only the issues they created; everybody else who sees the team edits all of them. The creator of
 * an issue never changes (`creator_id`), so this judges the issue a request is made on, never the team alone. A
 * member made a guest keeps the issues they created. Nobody edits in a team they cannot see.
 */
export function canEditIssue(
  actor: Actor,
  team: TeamAccess,
  issue: { creatorId: string },
): boolean {
  return canSeeTeam(actor, team) && (actor.role !== 'guest' || issue.creatorId === actor.memberId);
}

/** Creating an issue needs only to see the team: a guest creates issues and then edits them (`canEditIssue`). */
export function canCreateIssue(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team);
}

/** The ids of the teams the actor can see, in the order of `teams`. */
export function visibleTeamIds(actor: Actor, teams: readonly TeamAccess[]): string[] {
  return teams.filter((team) => canSeeTeam(actor, team)).map((team) => team.id);
}

// ---- Members, invites and teams (P1b) ----

/** A member as the rules see them. */
export type MemberAccess = { id: string; workspaceId: string; role: Role };

const isOwnerOrAdmin = (actor: Actor): boolean => actor.role === 'owner' || actor.role === 'admin';

/** Invite, deactivate, reactivate and administer people: owners and admins. */
export function canManageMembers(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}

/**
 * May this actor hand out `role`? An owner any role; an admin only `member` and `guest`, so an admin can never
 * create, keep or remove an admin or an owner by any route (role change, invite, reactivation).
 */
export function canGrantRole(actor: Actor, role: Role): boolean {
  if (actor.role === 'owner') return true;
  if (actor.role === 'admin') return role === 'member' || role === 'guest';
  return false;
}

/** An invite as the rules see it. */
export type InviteAccess = { workspaceId: string; role: Role };

/**
 * Create an invite for `role`: the right to manage members and to grant that role. `returningRole` is the role of a
 * DEACTIVATED member who has the invited address: the invite brings them back with the invited role, which is a
 * reactivation, so it also needs the right to grant the role they have now (an admin never reactivates an admin or an
 * owner, by any route).
 */
export function canInvite(actor: Actor, role: Role, returningRole?: Role): boolean {
  if (!canManageMembers(actor) || !canGrantRole(actor, role)) return false;
  return returningRole === undefined || canGrantRole(actor, returningRole);
}

/** Resend or revoke an invite: one of the actor's own workspace, whose role the actor may grant. */
export function canManageInvite(actor: Actor, invite: InviteAccess): boolean {
  if (invite.workspaceId !== actor.workspaceId) return false;
  return canManageMembers(actor) && canGrantRole(actor, invite.role);
}

/**
 * Change another member's role. Both the role they have and the role they get must be grantable by the actor, so
 * an admin can neither promote to admin or owner nor demote an admin or an owner; nobody changes their own role.
 */
export function canChangeMemberRole(actor: Actor, target: MemberAccess, newRole: Role): boolean {
  if (target.workspaceId !== actor.workspaceId) return false;
  if (target.id === actor.memberId) return false;
  return canGrantRole(actor, target.role) && canGrantRole(actor, newRole);
}

/** Deactivate (and, with the same rule, reactivate) a member: whoever may grant their role, never oneself. */
export function canDeactivateMember(actor: Actor, target: MemberAccess): boolean {
  if (target.workspaceId !== actor.workspaceId) return false;
  if (target.id === actor.memberId) return false;
  return canGrantRole(actor, target.role);
}

/**
 * The last-owner rule. `activeOwnerCount` is what the service counted after locking the workspace row; the
 * change would leave nobody if the target is an owner who stops being one (demoted or deactivated) and no other
 * active owner exists.
 */
export function wouldLeaveNoOwner(
  activeOwnerCount: number,
  target: { role: Role },
  change: { kind: 'role'; role: Role } | { kind: 'deactivate' },
): boolean {
  if (target.role !== 'owner') return false;
  const staysOwner = change.kind === 'role' && change.role === 'owner';
  if (staysOwner) return false;
  return activeOwnerCount <= 1;
}

/** Create and edit teams: owners and admins (a member never creates a team). */
export function canManageTeams(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}

/** Add or remove the people of a team: owners and admins, for the teams they can see. */
export function canManageTeamMembership(actor: Actor, team: TeamAccess): boolean {
  return canManageTeams(actor) && canSeeTeam(actor, team);
}

/**
 * The management-only directory of private teams (key, name and member count, never issues or people): owners
 * and admins.
 */
export function canListPrivateTeams(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}

/**
 * An owner or admin adds themselves to any team of their workspace, a private one included. This is the only way
 * into a private team that is not a plain invitation by one of its members; the service writes an audit entry
 * (`team.admin_joined`). It opens nothing else: seeing the team's issues still needs the membership it creates.
 */
export function canAddSelfToTeam(actor: Actor, team: TeamAccess): boolean {
  return canManageTeams(actor) && actor.workspaceId === team.workspaceId;
}

/**
 * Who is visible to whom. Another workspace: nobody. A guest sees themselves and the members who share a team
 * with them; every other role sees the whole workspace. `teamIds` is the target's own team list.
 */
export function canSeeMember(
  actor: Actor,
  target: { id: string; workspaceId: string; teamIds: ReadonlySet<string> },
): boolean {
  if (target.workspaceId !== actor.workspaceId) return false;
  if (actor.role !== 'guest') return true;
  if (target.id === actor.memberId) return true;
  for (const teamId of target.teamIds) if (actor.teamIds.has(teamId)) return true;
  return false;
}

/** Emails are administrative data: owners and admins only (the synced member profile never carries one). */
export function canSeeMemberEmail(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}

// ---- Labels and workflow states (P1d) ----

/**
 * Create, edit and archive a label. A workspace label (`team` null) is for owners and admins. A team label is for
 * anyone but a guest who can see the team: guests read labels, they do not define them.
 */
export function canManageLabels(actor: Actor, team: TeamAccess | null): boolean {
  if (team === null) return isOwnerOrAdmin(actor);
  return actor.role !== 'guest' && canSeeTeam(actor, team);
}

/** Create, edit and archive the workflow states of a team: owners and admins, for the teams they can see. */
export function canManageWorkflow(actor: Actor, team: TeamAccess): boolean {
  return isOwnerOrAdmin(actor) && canSeeTeam(actor, team);
}

// ---- Comments, attachments and documents (P1e) ----

/** Comment, react and resolve a thread: whoever can see the issue's team (a guest too). */
export function canComment(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team);
}

/** Edit a comment: only its author, and only while they can still see the team. Nobody edits another person's. */
export function canEditComment(
  actor: Actor,
  team: TeamAccess,
  comment: { authorId: string },
): boolean {
  return canSeeTeam(actor, team) && comment.authorId === actor.memberId;
}

/** Delete a comment: its author, or an owner or admin, for a team the actor can see. */
export function canDeleteComment(
  actor: Actor,
  team: TeamAccess,
  comment: { authorId: string },
): boolean {
  return canSeeTeam(actor, team) && (comment.authorId === actor.memberId || isOwnerOrAdmin(actor));
}

/** Attach a file to an issue: whoever can see the issue's team (a guest too). */
export function canAttach(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team);
}

/** Remove a file: its uploader, or anybody but a guest, for a team the actor can see. */
export function canRemoveAttachment(
  actor: Actor,
  team: TeamAccess,
  file: { uploaderId: string },
): boolean {
  return canSeeTeam(actor, team) && (file.uploaderId === actor.memberId || actor.role !== 'guest');
}

/** Read the documents of a team: whoever can see the team. */
export function canReadDocuments(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team);
}

/** Create, edit and archive documents: anybody but a guest who can see the team. Guests read. */
export function canEditDocuments(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team) && actor.role !== 'guest';
}

// ---- Saved views (P1f) ----

/** A saved view as the rules see it: who made it and whether the team shares it. `ownerId` is null for a view whose owner is gone. */
export type SavedViewAccess = { ownerId: string | null; shared: boolean };

const ownsView = (actor: Actor, view: SavedViewAccess): boolean =>
  view.ownerId !== null && view.ownerId === actor.memberId;

/**
 * Read a saved view: the team must be visible, and the view must be shared or the actor's own. A personal view is
 * never listed to anybody else, an owner or admin included; one whose team the actor no longer sees is gone for them.
 */
export function canSeeView(actor: Actor, team: TeamAccess, view: SavedViewAccess): boolean {
  return canSeeTeam(actor, team) && (view.shared || ownsView(actor, view));
}

/** Create a view in a team the actor can see. A guest creates personal views only (a shared view is a team's). */
export function canCreateView(actor: Actor, team: TeamAccess, shared: boolean): boolean {
  return canSeeTeam(actor, team) && (!shared || actor.role !== 'guest');
}

/**
 * Delete a view the actor can see: its owner (a guest owner of a shared view included, who may always take it down), or
 * an owner or admin for a shared view. The personal view of another person is not theirs to touch, whatever the role.
 */
export function canDeleteView(actor: Actor, team: TeamAccess, view: SavedViewAccess): boolean {
  if (!canSeeView(actor, team, view)) return false;
  return ownsView(actor, view) || (view.shared && isOwnerOrAdmin(actor));
}

/**
 * Edit the name, filter or display options of a view the actor can see: who may delete it, but a guest owner not while
 * the view is shared (a guest keeps personal views only; they can make it personal, which is a change to the view as it
 * will be, so callers judge an edit by the view after the change).
 */
export function canEditView(actor: Actor, team: TeamAccess, view: SavedViewAccess): boolean {
  if (!canDeleteView(actor, team, view)) return false;
  return !(view.shared && actor.role === 'guest');
}

// ---- Search (P1g) ----

/** Find an issue by its text: finding an issue is seeing it, so only in the teams the actor can see. */
export function canSearchIssues(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team);
}

// ---- Mentions (P1g) ----

/**
 * Be offered when somebody writes `@` in a team: a person the team can see, which is a person who can themselves see
 * the team. The candidate is judged as an actor of their own: another workspace, a private team they are not in and a
 * guest outside a public team all drop out, an owner or admin outside a private team included.
 */
export function canBeMentioned(candidate: Actor, team: TeamAccess): boolean {
  return canSeeTeam(candidate, team);
}

// ---- Issue templates (P1g) ----

/** Start an issue from a template: whoever can see the team, a guest too. */
export function canUseTemplates(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team);
}

/** Create, edit and delete the templates of a team: owners and admins, for the teams they can see. */
export function canManageTemplates(actor: Actor, team: TeamAccess): boolean {
  return isOwnerOrAdmin(actor) && canSeeTeam(actor, team);
}

// ---- Service accounts (P1i) ----

/**
 * Make, change and deactivate service accounts, and make or revoke their tokens: owners and admins. A service account
 * is a guest, so a leaked token can never reach any of this.
 */
export function canManageServiceAccounts(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}

/**
 * List a team on a service account: the actor manages service accounts and sees the team. An admin who is not in a
 * private team joins it first (`canAddSelfToTeam`, audited), so an account never opens a team its maker cannot see.
 */
export function canAssignTeamToServiceAccount(actor: Actor, team: TeamAccess): boolean {
  return canManageServiceAccounts(actor) && canSeeTeam(actor, team);
}

// ---- Handoffs (P2) ----
//
// A handoff belongs to the workspace and is private to its sender and its recipients: no role grants a read, an owner or
// an admin who is not a party sees nothing, and a service account is never a party (it has no sign-in). A recipient
// reads only once the handoff is released (the undo window has closed) and until it is canceled; the sender reads it at
// every stage. Whether a handoff is released or canceled is data the service passes in, not decided here.

/** What the rules need to know about a handoff, and nothing else (no title, no body). */
export type HandoffAccess = {
  workspaceId: string;
  senderId: string;
  recipientIds: readonly string[];
  released: boolean;
  canceled: boolean;
};

/** Read a handoff: the sender always; a recipient once it is released and not canceled. No role grants it. */
export function canReadHandoff(actor: Actor, handoff: HandoffAccess): boolean {
  if (actor.workspaceId !== handoff.workspaceId) return false;
  if (actor.memberId === handoff.senderId) return true;
  return handoff.released && !handoff.canceled && handoff.recipientIds.includes(actor.memberId);
}

/**
 * Send a handoff to this person: an active person (not a service account, not the actor) of the actor's workspace whom
 * the actor can see, and who can see the actor. `visibleToActor` and `seesActor` are the caller's `canSeeMember`
 * answers in each direction, so a guest sends only to people who share a team with them and receives only from them.
 */
export function canSendHandoff(
  actor: Actor,
  recipient: {
    id: string;
    workspaceId: string;
    kind: 'person' | 'service';
    deactivated: boolean;
    visibleToActor: boolean;
    seesActor: boolean;
  },
): boolean {
  return (
    recipient.workspaceId === actor.workspaceId &&
    recipient.kind === 'person' &&
    !recipient.deactivated &&
    recipient.id !== actor.memberId &&
    recipient.visibleToActor &&
    recipient.seesActor
  );
}

/** A recipient's status is their own: only that person, a recipient of this handoff, and only while they can read it. */
export function canSetHandoffStatus(
  actor: Actor,
  handoff: HandoffAccess,
  recipientId: string,
): boolean {
  return (
    actor.memberId === recipientId &&
    handoff.recipientIds.includes(recipientId) &&
    canReadHandoff(actor, handoff)
  );
}

/**
 * Cancel, close for a recipient, nudge or undo a send: the sender alone. A state rule (a nudge needs a released
 * handoff, an undo an unreleased one) is the service's, not this function's.
 */
export function canManageHandoff(actor: Actor, handoff: HandoffAccess): boolean {
  return actor.workspaceId === handoff.workspaceId && actor.memberId === handoff.senderId;
}

/**
 * Stage a file for a handoff: any active person of the workspace, a guest included (who may receive it is judged when the
 * handoff is sent, by `canSendHandoff`). A service account never uploads: it has no sign-in and no handoffs.
 */
export function canUploadHandoffFile(
  _actor: Actor,
  uploader: { kind: 'person' | 'service'; deactivated: boolean },
): boolean {
  return uploader.kind === 'person' && !uploader.deactivated;
}

/** Team load, the full team list and the period report: every member who is not a guest. */
export function canSeeTeamLoad(actor: Actor): boolean {
  return actor.role !== 'guest';
}

// ---- Notifications (P2) ----
//
// A notification belongs to its recipient alone: no role grants a read, so an owner or an admin sees none of someone
// else's, and marking one read or archiving it is the recipient's too. What it is about is judged at read time, not when
// it was made: the subject (an issue) is shown only while the reader can see the issue's team; a handoff is judged by
// `canReadHandoff`.

/** What the rules need to know about a notification, and nothing else (no kind, no subject). */
export type NotificationAccess = { workspaceId: string; recipientId: string };

/** Read, mark read or archive a notification: its recipient, in their own workspace. No role grants it. */
export function canReadNotification(actor: Actor, notification: NotificationAccess): boolean {
  return (
    actor.workspaceId === notification.workspaceId && actor.memberId === notification.recipientId
  );
}

/** Whether the reader may be shown what a notification is about: no team hides nothing, a team must be visible. */
export function canSeeNotificationSubject(actor: Actor, team?: TeamAccess | null): boolean {
  return !team || canSeeTeam(actor, team);
}

// ---- Cycles, projects, initiatives and triage (P4) ----

/**
 * Read the cycles of a team: whoever can see the team. A project is judged by the list of its teams, so every function
 * below that takes `teams` is true only through a team the actor can see; a project whose teams are all invisible to
 * the actor does not exist for them (404), its milestones, updates and documents included.
 */
export function canSeeCycle(actor: Actor, team: TeamAccess): boolean {
  return canSeeTeam(actor, team);
}

/** Rename a cycle or complete it early: anybody but a guest who can see the team. */
export function canManageCycle(actor: Actor, team: TeamAccess): boolean {
  return actor.role !== 'guest' && canSeeTeam(actor, team);
}

/** Change the cycle, triage and estimate settings of a team: owners and admins who can see the team. */
export function canConfigureTeamSettings(actor: Actor, team: TeamAccess): boolean {
  return isOwnerOrAdmin(actor) && canSeeTeam(actor, team);
}

/** Take issues out of the triage queue of a team (accept, decline, snooze): anybody but a guest who can see the team. */
export function canTriage(actor: Actor, team: TeamAccess): boolean {
  return actor.role !== 'guest' && canSeeTeam(actor, team);
}

/**
 * Seeing a project: at least one of its teams is visible (spec section 6). A project that spans a private team the actor is
 * not in, and a public team they are, is seen through the public one. An empty list sees nothing.
 */
export function canSeeProject(actor: Actor, teams: readonly TeamAccess[]): boolean {
  return teams.some((team) => canSeeTeam(actor, team));
}

/** Create a project: anybody but a guest, for a non-empty list of teams that the actor sees all of. */
export function canCreateProject(actor: Actor, teams: readonly TeamAccess[]): boolean {
  return (
    actor.role !== 'guest' && teams.length > 0 && teams.every((team) => canSeeTeam(actor, team))
  );
}

/**
 * Edit a project, its milestones, its members and its archive state: anybody but a guest who sees EVERY team of it. A
 * project that spans a team the person cannot see is read through the teams they have and edited only by someone who
 * sees all of them. An empty list edits nothing.
 */
export function canEditProject(actor: Actor, teams: readonly TeamAccess[]): boolean {
  return (
    actor.role !== 'guest' && teams.length > 0 && teams.every((team) => canSeeTeam(actor, team))
  );
}

/** Add a team to a project: the actor may edit the project (sees every team of it) and sees the team being added. */
export function canAddTeamToProject(
  actor: Actor,
  projectTeams: readonly TeamAccess[],
  team: TeamAccess,
): boolean {
  return canEditProject(actor, projectTeams) && canSeeTeam(actor, team);
}

/** Post a status update on a project: whoever may edit it. */
export function canPostProjectUpdate(actor: Actor, teams: readonly TeamAccess[]): boolean {
  return canEditProject(actor, teams);
}

/** Edit a project update: only its author, never as a guest, and only while they can still edit the project. */
export function canEditProjectUpdate(
  actor: Actor,
  teams: readonly TeamAccess[],
  update: { authorId: string },
): boolean {
  return canEditProject(actor, teams) && update.authorId === actor.memberId;
}

/** Delete a project update: its author, or an owner or admin, for a project the actor sees. */
export function canDeleteProjectUpdate(
  actor: Actor,
  teams: readonly TeamAccess[],
  update: { authorId: string },
): boolean {
  return (
    canSeeProject(actor, teams) && (update.authorId === actor.memberId || isOwnerOrAdmin(actor))
  );
}

/** Initiatives span teams and are not tied to one: everybody but a guest sees them. */
export function canSeeInitiative(actor: Actor): boolean {
  return actor.role !== 'guest';
}

/** Create an initiative: owners and admins. */
export function canCreateInitiative(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}

/** Edit, archive and fill an initiative: owners and admins, or its owner (never a guest). */
export function canManageInitiative(actor: Actor, initiative: { ownerId: string | null }): boolean {
  return (
    isOwnerOrAdmin(actor) ||
    (actor.role !== 'guest' && initiative.ownerId !== null && initiative.ownerId === actor.memberId)
  );
}

// ---- Connected clients ----
// A person sees and revokes their own tokens, connections and call history. An owner or admin sees and revokes
// those of every member of the workspace (metadata only: never a secret, never what a call carried). Nobody else's,
// and nothing of another workspace, whatever the role. What a token may do is a different question
// (`effectiveScopes`, packages/shared/src/mcp-scopes.ts): scopes only narrow what the person can already do.

/** The owner of a token, a connection or a call row: the only fields the rules read. */
export type McpAccessRow = { workspaceId: string; memberId: string };

const canManageMcpAccess = (actor: Actor, row: McpAccessRow): boolean =>
  actor.workspaceId === row.workspaceId &&
  (actor.memberId === row.memberId || isOwnerOrAdmin(actor));

/** List or revoke a personal token: its member, or an owner or admin of the same workspace. */
export function canManageMemberToken(actor: Actor, row: McpAccessRow): boolean {
  return canManageMcpAccess(actor, row);
}

/** List the tokens and connections of every member of the workspace, not only one's own: owners and admins. */
export function canSeeAllMcpAccess(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}

/** List or revoke a connection (an OAuth grant): the same rule as for a token. */
export function canManageMcpGrant(actor: Actor, row: McpAccessRow): boolean {
  return canManageMcpAccess(actor, row);
}

/** See the call history of a member: the same rule as for a token. */
export function canSeeMcpCalls(actor: Actor, row: McpAccessRow): boolean {
  return canManageMcpAccess(actor, row);
}

// ---- Moving a workspace in from another tool (P5) ----

/**
 * Connect to the other tool, read it, import, and finish the move: owners and admins, as the workspace's people are
 * theirs to manage. It has no target (it acts on the actor's own workspace). A service account is a guest, so it can
 * never run one; the routes also refuse a bearer token of any kind, because starting an import needs a person who has
 * signed in recently.
 */
export function canRunImport(actor: Actor): boolean {
  return isOwnerOrAdmin(actor);
}
