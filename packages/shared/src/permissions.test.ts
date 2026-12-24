import { describe, expect, it } from 'vitest';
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
  canManageMembers,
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
  canSeeCycle,
  canSeeInitiative,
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
  canUseTemplates,
  type HandoffAccess,
  OBJECT_TYPES,
  type Role,
  type TeamAccess,
  visibleTeamIds,
  wouldLeaveNoOwner,
} from './permissions.ts';

const WORKSPACE = '00000000-0000-4000-8000-000000000001';
const OTHER_WORKSPACE = '00000000-0000-4000-8000-000000000002';
const TEAM = '10000000-0000-4000-8000-000000000001';

const actor = (role: Role, teamIds: string[], workspaceId = WORKSPACE): Actor => ({
  workspaceId,
  memberId: '20000000-0000-4000-8000-000000000001',
  role,
  teamIds: new Set(teamIds),
});
const team = (over: Partial<TeamAccess> = {}): TeamAccess => ({
  id: TEAM,
  workspaceId: WORKSPACE,
  private: false,
  ...over,
});

// role x {public, private team} x {member of the team, not a member} -> can the actor see it?
const MATRIX: [Role, boolean, boolean, boolean][] = [
  ['owner', false, true, true],
  ['owner', false, false, true],
  ['owner', true, true, true],
  ['owner', true, false, false],
  ['admin', false, true, true],
  ['admin', false, false, true],
  ['admin', true, true, true],
  ['admin', true, false, false],
  ['member', false, true, true],
  ['member', false, false, true],
  ['member', true, true, true],
  ['member', true, false, false],
  ['guest', false, true, true],
  ['guest', false, false, false],
  ['guest', true, true, true],
  ['guest', true, false, false],
];

describe('canSeeTeam', () => {
  it.each(MATRIX)('%s, private=%s, in team=%s -> %s', (role, isPrivate, inTeam, expected) => {
    const result = canSeeTeam(actor(role, inTeam ? [TEAM] : []), team({ private: isPrivate }));

    expect(result).toBe(expected);
  });

  it.each(['owner', 'admin', 'member', 'guest'] as const)(
    'every role is denied a team of another workspace (%s)',
    (role) => {
      const other = team({ workspaceId: OTHER_WORKSPACE });

      // Even with the team id in the actor's own list: the workspace check comes first.
      expect(canSeeTeam(actor(role, [TEAM]), other)).toBe(false);
      expect(canEditIssue(actor(role, [TEAM]), other, { creatorId: SELF })).toBe(false);
    },
  );
});

describe('canEditIssue', () => {
  it.each(MATRIX.filter(([role]) => role !== 'guest'))(
    'canEditIssue: owner, admin and member edit any issue of a team they see (%s, private=%s, in team=%s -> %s)',
    (role, isPrivate, inTeam, expected) => {
      const a = actor(role, inTeam ? [TEAM] : []);
      const t = team({ private: isPrivate });

      expect(canEditIssue(a, t, { creatorId: SELF })).toBe(expected);
      expect(canEditIssue(a, t, { creatorId: OTHER_MEMBER })).toBe(expected);
    },
  );

  it('canEditIssue: a guest edits an issue they created and not one somebody else created', () => {
    const guest = actor('guest', [TEAM]);

    expect(canEditIssue(guest, team(), { creatorId: SELF })).toBe(true);
    expect(canEditIssue(guest, team(), { creatorId: OTHER_MEMBER })).toBe(false);
    // A private team the guest belongs to follows the same rule.
    expect(canEditIssue(guest, team({ private: true }), { creatorId: SELF })).toBe(true);
    expect(canEditIssue(guest, team({ private: true }), { creatorId: OTHER_MEMBER })).toBe(false);
  });

  it('canEditIssue: a member made a guest (same actor, role guest) keeps the issues they created', () => {
    const asMember = actor('member', [TEAM]);
    const asGuest: Actor = { ...asMember, role: 'guest' };

    expect(canEditIssue(asMember, team(), { creatorId: OTHER_MEMBER })).toBe(true);
    expect(canEditIssue(asGuest, team(), { creatorId: SELF })).toBe(true);
    expect(canEditIssue(asGuest, team(), { creatorId: OTHER_MEMBER })).toBe(false);
  });

  it('canEditIssue: a guest outside the team edits nothing, their own issue included', () => {
    const guest = actor('guest', []);

    for (const isPrivate of [false, true]) {
      expect(canEditIssue(guest, team({ private: isPrivate }), { creatorId: SELF })).toBe(false);
      expect(canEditIssue(guest, team({ private: isPrivate }), { creatorId: OTHER_MEMBER })).toBe(
        false,
      );
    }
  });

  it('canEditIssue: nobody edits in another workspace', () => {
    const other = team({ workspaceId: OTHER_WORKSPACE });

    for (const role of ROLES) {
      // Even with the team id in the actor's own list, and an issue the actor created.
      expect(canEditIssue(actor(role, [TEAM]), other, { creatorId: SELF })).toBe(false);
      expect(canEditIssue(actor(role, [TEAM]), other, { creatorId: OTHER_MEMBER })).toBe(false);
    }
  });
});

describe('canCreateIssue', () => {
  it.each(MATRIX)(
    'canCreateIssue: whoever sees the team creates, a guest included (%s, private=%s, in team=%s -> %s)',
    (role, isPrivate, inTeam, expected) => {
      const a = actor(role, inTeam ? [TEAM] : []);
      const t = team({ private: isPrivate });

      expect(canCreateIssue(a, t)).toBe(expected);
      expect(canCreateIssue(a, t)).toBe(canSeeTeam(a, t));
    },
  );

  it.each(MATRIX)(
    'canUseTemplates equals canCreateIssue (%s, private=%s, in team=%s)',
    (role, isPrivate, inTeam) => {
      const a = actor(role, inTeam ? [TEAM] : []);
      const t = team({ private: isPrivate });

      expect(canUseTemplates(a, t)).toBe(canCreateIssue(a, t));
    },
  );
});

describe('visibleTeamIds', () => {
  it('keeps input order and drops what the actor cannot see', () => {
    const teams: TeamAccess[] = [
      team({ id: 'c', private: false }),
      team({ id: 'b', private: true }),
      team({ id: 'a', private: true }),
      team({ id: 'z', private: false, workspaceId: OTHER_WORKSPACE }),
      team({ id: 'd', private: false }),
    ];

    expect(visibleTeamIds(actor('member', ['a']), teams)).toEqual(['c', 'a', 'd']);
    expect(visibleTeamIds(actor('guest', ['a']), teams)).toEqual(['a']);
    expect(visibleTeamIds(actor('owner', []), teams)).toEqual(['c', 'd']);
  });

  it('returns an empty list for no teams', () => {
    expect(visibleTeamIds(actor('owner', []), [])).toEqual([]);
  });
});

// ---- P1b: roles, guests and member administration (spec §6; expectations written out by hand) ----

const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];
const SELF = '20000000-0000-4000-8000-000000000001';
const OTHER_MEMBER = '20000000-0000-4000-8000-000000000002';

const target = (role: Role, over: Partial<{ id: string; workspaceId: string }> = {}) => ({
  id: OTHER_MEMBER,
  workspaceId: WORKSPACE,
  role,
  ...over,
});

describe('OBJECT_TYPES', () => {
  it('lists every object a permission decision is about', () => {
    expect([...OBJECT_TYPES]).toEqual([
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
    ]);
  });
});

describe('importing', () => {
  // Bringing a whole workspace in is for owners and admins. A service account is a guest, so it can never run one.
  it.each([
    ['owner', true],
    ['admin', true],
    ['member', false],
    ['guest', false],
  ] as [Role, boolean][])('canRunImport: %s -> %s', (role, expected) => {
    expect(canRunImport(actor(role, []))).toBe(expected);
    expect(canRunImport(actor(role, [TEAM]))).toBe(expected);
  });
});

describe('service accounts', () => {
  // Owners and admins make service accounts and their tokens; nobody else, a guest least of all.
  const TABLE: [Role, boolean][] = [
    ['owner', true],
    ['admin', true],
    ['member', false],
    ['guest', false],
  ];

  it.each(TABLE)('canManageServiceAccounts: %s -> %s', (role, expected) => {
    expect(canManageServiceAccounts(actor(role, []))).toBe(expected);
  });

  it('canManageServiceAccounts: a member made guest loses it', () => {
    expect(canManageServiceAccounts(actor('member', []))).toBe(false);
    expect(canManageServiceAccounts(actor('guest', [TEAM]))).toBe(false);
  });

  // role x {public, private} x {in the team, not in it} x another workspace -> may this team be listed on an account?
  const TEAMS: [Role, boolean, boolean, boolean][] = [
    ['owner', false, true, true],
    ['owner', false, false, true],
    ['owner', true, true, true],
    ['owner', true, false, false],
    ['admin', false, true, true],
    ['admin', false, false, true],
    ['admin', true, true, true],
    ['admin', true, false, false],
    ['member', false, true, false],
    ['member', false, false, false],
    ['guest', false, true, false],
    ['guest', true, true, false],
  ];

  it.each(TEAMS)(
    'canAssignTeamToServiceAccount: %s, private %s, member of it %s -> %s',
    (role, isPrivate, isMember, expected) => {
      const a = actor(role, isMember ? [TEAM] : []);
      expect(canAssignTeamToServiceAccount(a, team({ private: isPrivate }))).toBe(expected);
    },
  );

  it('canAssignTeamToServiceAccount: never a team of another workspace', () => {
    for (const role of ['owner', 'admin'] as const) {
      const a = actor(role, [TEAM]);
      expect(canAssignTeamToServiceAccount(a, team({ workspaceId: OTHER_WORKSPACE }))).toBe(false);
    }
  });
});

describe('canManageMembers, canManageTeams, canSeeMemberEmail, canListPrivateTeams', () => {
  // role -> allowed. Only owners and admins administer people and teams, see emails and list private teams.
  const ONLY_OWNER_AND_ADMIN: [Role, boolean][] = [
    ['owner', true],
    ['admin', true],
    ['member', false],
    ['guest', false],
  ];

  it.each(ONLY_OWNER_AND_ADMIN)('canManageMembers: %s -> %s', (role, expected) => {
    expect(canManageMembers(actor(role, []))).toBe(expected);
  });
  it.each(ONLY_OWNER_AND_ADMIN)(
    'canManageTeams (create and edit teams): %s -> %s',
    (role, expected) => {
      expect(canManageTeams(actor(role, []))).toBe(expected);
    },
  );
  it.each(ONLY_OWNER_AND_ADMIN)('canSeeMemberEmail: %s -> %s', (role, expected) => {
    expect(canSeeMemberEmail(actor(role, []))).toBe(expected);
  });
  it.each(ONLY_OWNER_AND_ADMIN)('canListPrivateTeams: %s -> %s', (role, expected) => {
    expect(canListPrivateTeams(actor(role, []))).toBe(expected);
  });
});

describe('canGrantRole', () => {
  // actor role, role to grant -> allowed. Only an owner grants admin or owner.
  const TABLE: [Role, Role, boolean][] = [
    ['owner', 'owner', true],
    ['owner', 'admin', true],
    ['owner', 'member', true],
    ['owner', 'guest', true],
    ['admin', 'owner', false],
    ['admin', 'admin', false],
    ['admin', 'member', true],
    ['admin', 'guest', true],
    ['member', 'owner', false],
    ['member', 'admin', false],
    ['member', 'member', false],
    ['member', 'guest', false],
    ['guest', 'owner', false],
    ['guest', 'admin', false],
    ['guest', 'member', false],
    ['guest', 'guest', false],
  ];

  it.each(TABLE)('%s grants %s -> %s', (actorRole, granted, expected) => {
    expect(canGrantRole(actor(actorRole, []), granted)).toBe(expected);
  });
});

describe('canInvite (create an invite; a deactivated member the invite brings back counts too)', () => {
  it.each([
    ['owner', 'owner', undefined, true],
    ['owner', 'guest', 'owner', true],
    ['admin', 'member', undefined, true],
    ['admin', 'guest', 'member', true],
    ['admin', 'guest', 'guest', true],
    ['admin', 'member', 'admin', false],
    ['admin', 'member', 'owner', false],
    ['admin', 'admin', undefined, false],
    ['member', 'guest', undefined, false],
    ['guest', 'guest', undefined, false],
  ] as const)('%s invites a %s (returning role %s): %s', (actorRole, role, returning, expected) => {
    expect(canInvite(actor(actorRole, []), role, returning)).toBe(expected);
  });
});

describe('canManageInvite (resend or revoke)', () => {
  it.each([
    ['owner', 'owner', true],
    ['owner', 'admin', true],
    ['admin', 'member', true],
    ['admin', 'guest', true],
    ['admin', 'admin', false],
    ['admin', 'owner', false],
    ['member', 'guest', false],
    ['guest', 'guest', false],
  ] as const)('%s on an invite for %s: %s', (actorRole, inviteRole, expected) => {
    expect(
      canManageInvite(actor(actorRole, []), { workspaceId: WORKSPACE, role: inviteRole }),
    ).toBe(expected);
  });

  it('an invite of another workspace is closed to every role', () => {
    for (const role of ['owner', 'admin', 'member', 'guest'] as const) {
      expect(
        canManageInvite(actor(role, []), { workspaceId: OTHER_WORKSPACE, role: 'guest' }),
        role,
      ).toBe(false);
    }
  });
});

describe('canChangeMemberRole', () => {
  // actor role, target current role, new role -> allowed (target is another member of the same workspace).
  const TABLE: [Role, Role, Role, boolean][] = [
    ['owner', 'admin', 'owner', true],
    ['owner', 'owner', 'admin', true],
    ['owner', 'member', 'admin', true],
    ['owner', 'admin', 'guest', true],
    ['admin', 'member', 'guest', true],
    ['admin', 'guest', 'member', true],
    ['admin', 'member', 'admin', false],
    ['admin', 'guest', 'owner', false],
    ['admin', 'admin', 'member', false],
    ['admin', 'owner', 'member', false],
    ['admin', 'owner', 'admin', false],
    ['member', 'guest', 'member', false],
    ['member', 'member', 'guest', false],
    ['guest', 'member', 'guest', false],
  ];

  it.each(TABLE)('%s changes a %s to %s -> %s', (actorRole, current, next, expected) => {
    expect(canChangeMemberRole(actor(actorRole, []), target(current), next)).toBe(expected);
  });

  it.each(ROLES)('a %s can never change their own role, whatever the new role', (role) => {
    for (const next of ROLES) {
      expect(canChangeMemberRole(actor(role, []), target(role, { id: SELF }), next)).toBe(false);
    }
  });

  it.each(ROLES)('a %s can never change the role of a member of another workspace', (role) => {
    const foreign = target('member', { workspaceId: OTHER_WORKSPACE });
    for (const next of ROLES) {
      expect(canChangeMemberRole(actor(role, []), foreign, next)).toBe(false);
    }
  });
});

describe('canDeactivateMember', () => {
  // actor role, target role -> allowed. Reactivation follows the same rule.
  const TABLE: [Role, Role, boolean][] = [
    ['owner', 'owner', true],
    ['owner', 'admin', true],
    ['owner', 'member', true],
    ['owner', 'guest', true],
    ['admin', 'owner', false],
    ['admin', 'admin', false],
    ['admin', 'member', true],
    ['admin', 'guest', true],
    ['member', 'guest', false],
    ['member', 'member', false],
    ['guest', 'guest', false],
  ];

  it.each(TABLE)('%s deactivates a %s -> %s', (actorRole, targetRole, expected) => {
    expect(canDeactivateMember(actor(actorRole, []), target(targetRole))).toBe(expected);
  });

  it.each(ROLES)('a %s can never deactivate themselves', (role) => {
    expect(canDeactivateMember(actor(role, []), target(role, { id: SELF }))).toBe(false);
  });

  it.each(ROLES)('a %s can never deactivate a member of another workspace', (role) => {
    expect(
      canDeactivateMember(actor(role, []), target('guest', { workspaceId: OTHER_WORKSPACE })),
    ).toBe(false);
  });
});

describe('wouldLeaveNoOwner (the last-owner rule; the service passes the count it read under lock)', () => {
  it('an owner demoted or deactivated while being the only active owner leaves nobody', () => {
    expect(wouldLeaveNoOwner(1, { role: 'owner' }, { kind: 'role', role: 'admin' })).toBe(true);
    expect(wouldLeaveNoOwner(1, { role: 'owner' }, { kind: 'role', role: 'guest' })).toBe(true);
    expect(wouldLeaveNoOwner(1, { role: 'owner' }, { kind: 'deactivate' })).toBe(true);
  });

  it('two or more active owners: one may step down or be deactivated', () => {
    expect(wouldLeaveNoOwner(2, { role: 'owner' }, { kind: 'role', role: 'admin' })).toBe(false);
    expect(wouldLeaveNoOwner(2, { role: 'owner' }, { kind: 'deactivate' })).toBe(false);
  });

  it('keeping the owner role, or touching somebody who is not an owner, never empties the workspace', () => {
    expect(wouldLeaveNoOwner(1, { role: 'owner' }, { kind: 'role', role: 'owner' })).toBe(false);
    expect(wouldLeaveNoOwner(1, { role: 'admin' }, { kind: 'role', role: 'owner' })).toBe(false);
    expect(wouldLeaveNoOwner(1, { role: 'member' }, { kind: 'deactivate' })).toBe(false);
  });

  it('a count of zero (already broken) still refuses to remove an owner', () => {
    expect(wouldLeaveNoOwner(0, { role: 'owner' }, { kind: 'deactivate' })).toBe(true);
  });
});

describe('canManageTeamMembership (add or remove people of a team the actor can see)', () => {
  // role, private, actor in team -> allowed. Owner and admin only, and only where they can see the team.
  const TABLE: [Role, boolean, boolean, boolean][] = [
    ['owner', false, true, true],
    ['owner', false, false, true],
    ['owner', true, true, true],
    ['owner', true, false, false],
    ['admin', false, true, true],
    ['admin', false, false, true],
    ['admin', true, true, true],
    ['admin', true, false, false],
    ['member', false, true, false],
    ['member', false, false, false],
    ['member', true, true, false],
    ['member', true, false, false],
    ['guest', false, true, false],
    ['guest', false, false, false],
    ['guest', true, true, false],
    ['guest', true, false, false],
  ];

  it.each(TABLE)('%s, private=%s, in team=%s -> %s', (role, isPrivate, inTeam, expected) => {
    const result = canManageTeamMembership(
      actor(role, inTeam ? [TEAM] : []),
      team({ private: isPrivate }),
    );

    expect(result).toBe(expected);
  });

  it.each(ROLES)('%s: a team of another workspace is never manageable', (role) => {
    expect(
      canManageTeamMembership(actor(role, [TEAM]), team({ workspaceId: OTHER_WORKSPACE })),
    ).toBe(false);
  });
});

describe('canAddSelfToTeam (owner or admin joins any team of their workspace, private ones included)', () => {
  // role, private, actor in team -> allowed. The audit entry `team.admin_joined` is the service's job.
  const TABLE: [Role, boolean, boolean, boolean][] = [
    ['owner', false, false, true],
    ['owner', true, false, true],
    ['owner', true, true, true],
    ['admin', false, false, true],
    ['admin', true, false, true],
    ['admin', true, true, true],
    ['member', false, false, false],
    ['member', true, false, false],
    ['guest', false, false, false],
    ['guest', true, false, false],
  ];

  it.each(TABLE)('%s, private=%s, in team=%s -> %s', (role, isPrivate, inTeam, expected) => {
    expect(canAddSelfToTeam(actor(role, inTeam ? [TEAM] : []), team({ private: isPrivate }))).toBe(
      expected,
    );
  });

  it.each(ROLES)('%s: a team of another workspace is never joinable', (role) => {
    expect(canAddSelfToTeam(actor(role, [TEAM]), team({ workspaceId: OTHER_WORKSPACE }))).toBe(
      false,
    );
  });

  it('joining does not open the issues: seeing the team still needs membership', () => {
    const admin = actor('admin', []);
    const secret = team({ private: true });

    expect(canAddSelfToTeam(admin, secret)).toBe(true);
    expect(canSeeTeam(admin, secret)).toBe(false);
    expect(canEditIssue(admin, secret, { creatorId: OTHER_MEMBER })).toBe(false);
  });
});

describe('canSeeMember', () => {
  const view = (
    actorRole: Role,
    actorTeams: string[],
    over: {
      id?: string;
      workspaceId?: string;
      teamIds?: string[];
    } = {},
  ) =>
    canSeeMember(actor(actorRole, actorTeams), {
      id: over.id ?? OTHER_MEMBER,
      workspaceId: over.workspaceId ?? WORKSPACE,
      teamIds: new Set(over.teamIds ?? []),
    });

  it.each(['owner', 'admin', 'member'] as const)(
    'a %s sees every member of the workspace, in a shared team or not',
    (role) => {
      expect(view(role, [], { teamIds: [] })).toBe(true);
      expect(view(role, [TEAM], { teamIds: [TEAM] })).toBe(true);
    },
  );

  it('a guest sees a member who shares a team with them', () => {
    expect(view('guest', [TEAM], { teamIds: [TEAM, 'other'] })).toBe(true);
  });

  it('a guest does not see a member who shares no team with them', () => {
    expect(view('guest', [TEAM], { teamIds: ['other'] })).toBe(false);
    expect(view('guest', [TEAM], { teamIds: [] })).toBe(false);
    expect(view('guest', [], { teamIds: [TEAM] })).toBe(false);
  });

  it('a guest always sees themselves, even with no team', () => {
    expect(view('guest', [], { id: SELF, teamIds: [] })).toBe(true);
  });

  it.each(ROLES)('a %s never sees a member of another workspace', (role) => {
    expect(view(role, [TEAM], { workspaceId: OTHER_WORKSPACE, teamIds: [TEAM] })).toBe(false);
    // Same member id as the actor's own, but in another workspace: still no.
    expect(view(role, [TEAM], { id: SELF, workspaceId: OTHER_WORKSPACE, teamIds: [TEAM] })).toBe(
      false,
    );
  });
});

describe('canManageLabels and canManageWorkflow', () => {
  it('a workspace label is for owners and admins', () => {
    expect(canManageLabels(actor('owner', []), null)).toBe(true);
    expect(canManageLabels(actor('admin', []), null)).toBe(true);
    expect(canManageLabels(actor('member', [TEAM]), null)).toBe(false);
    expect(canManageLabels(actor('guest', [TEAM]), null)).toBe(false);
  });

  it('a team label is for anyone but a guest who can see the team', () => {
    expect(canManageLabels(actor('member', []), team())).toBe(true);
    expect(canManageLabels(actor('member', []), team({ private: true }))).toBe(false);
    expect(canManageLabels(actor('member', [TEAM]), team({ private: true }))).toBe(true);
    expect(canManageLabels(actor('guest', [TEAM]), team())).toBe(false);
    expect(canManageLabels(actor('admin', []), team({ workspaceId: OTHER_WORKSPACE }))).toBe(false);
  });

  it('workflow states are for owners and admins who can see the team', () => {
    expect(canManageWorkflow(actor('owner', []), team())).toBe(true);
    expect(canManageWorkflow(actor('admin', []), team())).toBe(true);
    expect(canManageWorkflow(actor('admin', []), team({ private: true }))).toBe(false);
    expect(canManageWorkflow(actor('admin', [TEAM]), team({ private: true }))).toBe(true);
    expect(canManageWorkflow(actor('member', [TEAM]), team())).toBe(false);
    expect(canManageWorkflow(actor('guest', [TEAM]), team())).toBe(false);
    expect(canManageWorkflow(actor('owner', []), team({ workspaceId: OTHER_WORKSPACE }))).toBe(
      false,
    );
  });
});

describe('comments, attachments and documents', () => {
  const OTHER = OTHER_MEMBER;
  type Relation = 'in team' | 'public, not in team' | 'private, not in team' | 'other workspace';
  const RELATIONS: Relation[] = [
    'in team',
    'public, not in team',
    'private, not in team',
    'other workspace',
  ];
  const world = (role: Role, relation: Relation) => ({
    actor: actor(role, relation === 'in team' || relation === 'other workspace' ? [TEAM] : []),
    team: team({
      private: relation === 'private, not in team',
      workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
    }),
  });
  // Who can see the team in each relation (a guest outside the team sees nothing): the base every rule builds on.
  const sees = (role: Role, relation: Relation): boolean =>
    relation === 'in team' || (relation === 'public, not in team' && role !== 'guest');

  describe.each(ROLES)('as %s', (role) => {
    it.each(RELATIONS)('comment and attach follow the team (%s)', (relation) => {
      const { actor: a, team: t } = world(role, relation);

      expect(canComment(a, t)).toBe(sees(role, relation));
      expect(canAttach(a, t)).toBe(sees(role, relation));
      expect(canReadDocuments(a, t)).toBe(sees(role, relation));
    });

    it.each(RELATIONS)(
      'edit a comment: only the author, and only with sight of the team (%s)',
      (relation) => {
        const { actor: a, team: t } = world(role, relation);

        expect(canEditComment(a, t, { authorId: SELF })).toBe(sees(role, relation));
        expect(canEditComment(a, t, { authorId: OTHER })).toBe(false);
      },
    );

    it.each(RELATIONS)('delete a comment: the author, or an owner or admin (%s)', (relation) => {
      const { actor: a, team: t } = world(role, relation);
      const staff = role === 'owner' || role === 'admin';

      expect(canDeleteComment(a, t, { authorId: SELF })).toBe(sees(role, relation));
      expect(canDeleteComment(a, t, { authorId: OTHER })).toBe(sees(role, relation) && staff);
    });

    it.each(RELATIONS)('remove a file: the uploader, or anyone but a guest (%s)', (relation) => {
      const { actor: a, team: t } = world(role, relation);

      expect(canRemoveAttachment(a, t, { uploaderId: SELF })).toBe(sees(role, relation));
      expect(canRemoveAttachment(a, t, { uploaderId: OTHER })).toBe(
        sees(role, relation) && role !== 'guest',
      );
    });

    it.each(RELATIONS)(
      'edit documents: anyone but a guest, with sight of the team (%s)',
      (relation) => {
        const { actor: a, team: t } = world(role, relation);

        expect(canEditDocuments(a, t)).toBe(sees(role, relation) && role !== 'guest');
      },
    );
  });

  it('a guest comments and attaches in their team but cannot edit its documents', () => {
    const guest = actor('guest', [TEAM]);

    expect(canComment(guest, team())).toBe(true);
    expect(canAttach(guest, team())).toBe(true);
    expect(canReadDocuments(guest, team())).toBe(true);
    expect(canEditDocuments(guest, team())).toBe(false);
  });

  it('an admin may delete another author comment, a member may not', () => {
    expect(canDeleteComment(actor('admin', [TEAM]), team(), { authorId: OTHER })).toBe(true);
    expect(canDeleteComment(actor('member', [TEAM]), team(), { authorId: OTHER })).toBe(false);
  });

  it('an owner is not allowed to edit another author comment', () => {
    expect(canEditComment(actor('owner', [TEAM]), team(), { authorId: OTHER })).toBe(false);
  });
});

describe('saved views', () => {
  const OTHER = OTHER_MEMBER;
  type Relation = 'in team' | 'public, not in team' | 'private, not in team' | 'other workspace';
  const RELATIONS: Relation[] = [
    'in team',
    'public, not in team',
    'private, not in team',
    'other workspace',
  ];
  const world = (role: Role, relation: Relation) => ({
    actor: actor(role, relation === 'in team' || relation === 'other workspace' ? [TEAM] : []),
    team: team({
      private: relation === 'private, not in team',
      workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
    }),
  });
  const sees = (role: Role, relation: Relation): boolean =>
    relation === 'in team' || (relation === 'public, not in team' && role !== 'guest');
  const mine = { ownerId: SELF, shared: false };
  const myShared = { ownerId: SELF, shared: true };
  const otherPersonal = { ownerId: OTHER, shared: false };
  const otherShared = { ownerId: OTHER, shared: true };

  it('OBJECT_TYPES names the saved view', () => {
    expect(OBJECT_TYPES).toContain('saved_view');
  });

  describe.each(ROLES)('as %s', (role) => {
    it.each(RELATIONS)('see: my own personal view needs sight of the team (%s)', (relation) => {
      const { actor: a, team: t } = world(role, relation);

      expect(canSeeView(a, t, mine)).toBe(sees(role, relation));
      expect(canSeeView(a, t, myShared)).toBe(sees(role, relation));
    });

    it.each(RELATIONS)("see: another person's view is only for a shared one (%s)", (relation) => {
      const { actor: a, team: t } = world(role, relation);

      expect(canSeeView(a, t, otherPersonal)).toBe(false);
      expect(canSeeView(a, t, otherShared)).toBe(sees(role, relation));
    });

    it.each(RELATIONS)(
      'create: personal follows the team, shared is not for a guest (%s)',
      (relation) => {
        const { actor: a, team: t } = world(role, relation);

        expect(canCreateView(a, t, false)).toBe(sees(role, relation));
        expect(canCreateView(a, t, true)).toBe(sees(role, relation) && role !== 'guest');
      },
    );

    it.each(RELATIONS)(
      'edit: the owner edits their own, with sight of the team (%s)',
      (relation) => {
        const { actor: a, team: t } = world(role, relation);

        expect(canEditView(a, t, mine)).toBe(sees(role, relation));
        // A guest keeps personal views only: while a view of theirs is shared they cannot edit it.
        expect(canEditView(a, t, myShared)).toBe(sees(role, relation) && role !== 'guest');
      },
    );

    it.each(RELATIONS)(
      'delete: the owner deletes their own, a guest too, with sight of the team (%s)',
      (relation) => {
        const { actor: a, team: t } = world(role, relation);

        expect(canDeleteView(a, t, mine)).toBe(sees(role, relation));
        expect(canDeleteView(a, t, myShared)).toBe(sees(role, relation));
        expect(canDeleteView(a, t, otherPersonal)).toBe(false);
        expect(canDeleteView(a, t, otherShared)).toBe(
          sees(role, relation) && (role === 'owner' || role === 'admin'),
        );
      },
    );

    it.each(RELATIONS)(
      'edit: nobody edits the personal view of another person (%s)',
      (relation) => {
        const { actor: a, team: t } = world(role, relation);

        expect(canEditView(a, t, otherPersonal)).toBe(false);
      },
    );

    it.each(RELATIONS)(
      'edit: an owner or admin edits a shared view of another person (%s)',
      (relation) => {
        const { actor: a, team: t } = world(role, relation);

        expect(canEditView(a, t, otherShared)).toBe(
          sees(role, relation) && (role === 'owner' || role === 'admin'),
        );
      },
    );
  });

  it('a shared view without an owner is edited by an owner or admin only', () => {
    const orphan = { ownerId: null, shared: true };

    expect(canEditView(actor('admin', [TEAM]), team(), orphan)).toBe(true);
    expect(canEditView(actor('member', [TEAM]), team(), orphan)).toBe(false);
  });

  it('a personal view without an owner is edited by nobody', () => {
    const orphan = { ownerId: null, shared: false };

    expect(canEditView(actor('owner', [TEAM]), team(), orphan)).toBe(false);
    expect(canSeeView(actor('owner', [TEAM]), team(), orphan)).toBe(false);
  });
});

describe('canSearchIssues', () => {
  const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];
  const RELATIONS = [
    'in team',
    'public, not in team',
    'private, not in team',
    'other workspace',
  ] as const;

  describe.each(ROLES)('as %s', (role) => {
    it.each(RELATIONS)('equals canSeeTeam (%s)', (relation) => {
      const a = actor(role, relation === 'in team' || relation === 'other workspace' ? [TEAM] : []);
      const t = team({
        private: relation === 'private, not in team',
        workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
      });

      expect(canSearchIssues(a, t)).toBe(canSeeTeam(a, t));
    });
  });

  it('is never true for a private team the actor is not in, an owner or admin included', () => {
    expect(canSearchIssues(actor('owner', []), team({ private: true }))).toBe(false);
    expect(canSearchIssues(actor('admin', []), team({ private: true }))).toBe(false);
  });
});

describe('canBeMentioned', () => {
  const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];
  const RELATIONS = [
    'in team',
    'public, not in team',
    'private, not in team',
    'other workspace',
  ] as const;

  describe.each(ROLES)('candidate is a %s', (role) => {
    it.each(RELATIONS)('equals canSeeTeam of the candidate (%s)', (relation) => {
      const candidate = actor(
        role,
        relation === 'in team' || relation === 'other workspace' ? [TEAM] : [],
      );
      const t = team({
        private: relation === 'private, not in team',
        workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
      });

      expect(canBeMentioned(candidate, t)).toBe(canSeeTeam(candidate, t));
    });
  });

  it('names who can be mentioned in a team, role by role', () => {
    // in the team: everybody; public and not in it: all but a guest; private and not in it: nobody; another workspace: nobody
    for (const role of ROLES) {
      expect(canBeMentioned(actor(role, [TEAM]), team({ private: true }))).toBe(true);
      expect(canBeMentioned(actor(role, []), team())).toBe(role !== 'guest');
      expect(canBeMentioned(actor(role, []), team({ private: true }))).toBe(false);
      expect(canBeMentioned(actor(role, [TEAM], OTHER_WORKSPACE), team())).toBe(false);
    }
  });
});

describe('issue templates', () => {
  const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];
  const RELATIONS = [
    'in team',
    'public, not in team',
    'private, not in team',
    'other workspace',
  ] as const;
  const scenario = (role: Role, relation: (typeof RELATIONS)[number]) => ({
    a: actor(role, relation === 'in team' || relation === 'other workspace' ? [TEAM] : []),
    t: team({
      private: relation === 'private, not in team',
      workspaceId: relation === 'other workspace' ? OTHER_WORKSPACE : WORKSPACE,
    }),
  });

  describe.each(ROLES)('as %s', (role) => {
    it.each(RELATIONS)('uses templates exactly where the team is visible (%s)', (relation) => {
      const { a, t } = scenario(role, relation);

      expect(canUseTemplates(a, t)).toBe(canSeeTeam(a, t));
    });

    it.each(RELATIONS)(
      'manages them only as an owner or admin who sees the team (%s)',
      (relation) => {
        const { a, t } = scenario(role, relation);

        expect(canManageTemplates(a, t)).toBe(
          (role === 'owner' || role === 'admin') && canSeeTeam(a, t),
        );
      },
    );
  });

  it('lets a guest use the templates of their own team and never manage them', () => {
    expect(canUseTemplates(actor('guest', [TEAM]), team())).toBe(true);
    expect(canManageTemplates(actor('guest', [TEAM]), team())).toBe(false);
    expect(canManageTemplates(actor('member', [TEAM]), team())).toBe(false);
  });

  it('never lets an owner or admin outside a private team use or manage its templates', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(canUseTemplates(actor(role, []), team({ private: true }))).toBe(false);
      expect(canManageTemplates(actor(role, []), team({ private: true }))).toBe(false);
    }
  });
});

describe('handoffs', () => {
  const ME = '20000000-0000-4000-8000-000000000001';
  const OTHER = '20000000-0000-4000-8000-000000000002';
  const THIRD = '20000000-0000-4000-8000-000000000003';
  const access = (over: Partial<HandoffAccess> = {}): HandoffAccess => ({
    workspaceId: WORKSPACE,
    senderId: OTHER,
    recipientIds: [THIRD],
    released: true,
    canceled: false,
    ...over,
  });
  const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];

  describe.each(ROLES)('as %s', (role) => {
    // The privacy rule: a role never opens a handoff its holder is not a party to.
    it('reads nothing of a handoff they are not a party to, even a released one', () => {
      expect(canReadHandoff(actor(role, [TEAM]), access())).toBe(false);
    });

    it('reads a handoff they sent, at every stage', () => {
      const mine = { senderId: ME, recipientIds: [OTHER] };
      expect(canReadHandoff(actor(role, []), access({ ...mine, released: false }))).toBe(true);
      expect(canReadHandoff(actor(role, []), access({ ...mine, canceled: true }))).toBe(true);
    });

    it('reads a handoff sent to them only while it is released and not canceled', () => {
      const toMe = { recipientIds: [ME] };
      expect(canReadHandoff(actor(role, []), access(toMe))).toBe(true);
      expect(canReadHandoff(actor(role, []), access({ ...toMe, released: false }))).toBe(false);
      expect(canReadHandoff(actor(role, []), access({ ...toMe, canceled: true }))).toBe(false);
    });

    it('reads nothing in another workspace, even as both parties', () => {
      const foreign = access({ workspaceId: OTHER_WORKSPACE, senderId: ME, recipientIds: [ME] });
      expect(canReadHandoff(actor(role, []), foreign)).toBe(false);
      expect(canManageHandoff(actor(role, []), foreign)).toBe(false);
    });

    it('manages only a handoff they sent', () => {
      expect(canManageHandoff(actor(role, []), access({ senderId: ME }))).toBe(true);
      expect(canManageHandoff(actor(role, []), access({ recipientIds: [ME] }))).toBe(false);
      expect(canManageHandoff(actor(role, []), access())).toBe(false);
    });

    it('sets only their own status, as a recipient of a released handoff', () => {
      const toMe = access({ recipientIds: [ME] });
      expect(canSetHandoffStatus(actor(role, []), toMe, ME)).toBe(true);
      expect(canSetHandoffStatus(actor(role, []), toMe, OTHER)).toBe(false);
      expect(canSetHandoffStatus(actor(role, []), { ...toMe, released: false }, ME)).toBe(false);
      expect(canSetHandoffStatus(actor(role, []), access({ senderId: ME }), ME)).toBe(false);
    });
  });

  const person = {
    id: OTHER,
    workspaceId: WORKSPACE,
    kind: 'person' as const,
    deactivated: false,
    visibleToActor: true,
    seesActor: true,
  };

  it('sends to an active, visible person of the same workspace', () => {
    expect(canSendHandoff(actor('member', []), person)).toBe(true);
    expect(canSendHandoff(actor('member', []), { ...person, visibleToActor: false })).toBe(false);
    // A guest recipient who cannot see the sender is closed too (receiving follows the same sight as sending).
    expect(canSendHandoff(actor('owner', []), { ...person, seesActor: false })).toBe(false);
    expect(canSendHandoff(actor('member', []), { ...person, kind: 'service' })).toBe(false);
    expect(canSendHandoff(actor('member', []), { ...person, deactivated: true })).toBe(false);
    expect(canSendHandoff(actor('member', []), { ...person, id: ME })).toBe(false);
    expect(canSendHandoff(actor('member', []), { ...person, workspaceId: OTHER_WORKSPACE })).toBe(
      false,
    );
  });

  it('shows team load to everybody but a guest', () => {
    expect(ROLES.map((role) => canSeeTeamLoad(actor(role, [])))).toEqual([true, true, true, false]);
  });
});

// ---- Planning (P4) ----

describe('notifications', () => {
  const ME = '20000000-0000-4000-8000-000000000001';
  const OTHER = '20000000-0000-4000-8000-000000000002';
  const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];

  describe.each(ROLES)('as %s', (role) => {
    it('reads, marks and archives their own notification only', () => {
      expect(
        canReadNotification(actor(role, []), { workspaceId: WORKSPACE, recipientId: ME }),
      ).toBe(true);
      expect(
        canReadNotification(actor(role, [TEAM]), { workspaceId: WORKSPACE, recipientId: OTHER }),
      ).toBe(false);
    });

    it('never reads one of another workspace, even one addressed to the same member id', () => {
      expect(
        canReadNotification(actor(role, []), { workspaceId: OTHER_WORKSPACE, recipientId: ME }),
      ).toBe(false);
    });

    it('sees a subject without a team, and one in a team only when the team is visible', () => {
      expect(canSeeNotificationSubject(actor(role, []), null)).toBe(true);
      expect(canSeeNotificationSubject(actor(role, []))).toBe(true);
      const hidden = { id: TEAM, workspaceId: WORKSPACE, private: true };
      expect(canSeeNotificationSubject(actor(role, []), hidden)).toBe(false);
      expect(canSeeNotificationSubject(actor(role, [TEAM]), hidden)).toBe(true);
    });
  });
});

describe('planning rules', () => {
  const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];
  const SELF = '20000000-0000-4000-8000-000000000001';
  const OTHER = '20000000-0000-4000-8000-000000000002';
  const PUBLIC = team({ id: '10000000-0000-4000-8000-0000000000a1' });
  const PRIVATE = team({ id: '10000000-0000-4000-8000-0000000000a2', private: true });
  const ABROAD = team({ id: '10000000-0000-4000-8000-0000000000a3', workspaceId: OTHER_WORKSPACE });
  const isAdmin = (role: Role) => role === 'owner' || role === 'admin';

  describe.each(ROLES)('as %s', (role) => {
    const inPublic = actor(role, [PUBLIC.id]);
    const outside = actor(role, []);

    it('sees a project through any one team they can see', () => {
      expect(canSeeProject(inPublic, [PUBLIC])).toBe(true);
      expect(canSeeProject(inPublic, [PRIVATE, PUBLIC])).toBe(true);
      expect(canSeeProject(inPublic, [PRIVATE])).toBe(false);
      expect(canSeeProject(inPublic, [])).toBe(false);
      expect(canSeeProject(inPublic, [ABROAD])).toBe(false);
      // A public team the person is not in: everybody but a guest.
      expect(canSeeProject(outside, [PUBLIC])).toBe(role !== 'guest');
      // Never a private team, an owner or admin included.
      expect(canSeeProject(outside, [PRIVATE])).toBe(false);
      expect(canSeeProject(outside, [PRIVATE, PUBLIC])).toBe(role !== 'guest');
    });

    it('creates a project only as a non-guest who sees every team of it', () => {
      expect(canCreateProject(inPublic, [PUBLIC])).toBe(role !== 'guest');
      expect(canCreateProject(inPublic, [PUBLIC, PRIVATE])).toBe(false);
      expect(canCreateProject(inPublic, [])).toBe(false);
      expect(canCreateProject(actor(role, [PUBLIC.id, PRIVATE.id]), [PUBLIC, PRIVATE])).toBe(
        role !== 'guest',
      );
      expect(canCreateProject(inPublic, [PUBLIC, ABROAD])).toBe(false);
    });

    it('edits a project (and its milestones, members and archive) only as a non-guest who sees EVERY team of it', () => {
      expect(canEditProject(inPublic, [PUBLIC])).toBe(role !== 'guest');
      expect(canEditProject(actor(role, [PUBLIC.id, PRIVATE.id]), [PUBLIC, PRIVATE])).toBe(
        role !== 'guest',
      );
      // Read through one team, not edited: the hidden team is not theirs.
      expect(canEditProject(outside, [PUBLIC, PRIVATE])).toBe(false);
      expect(canEditProject(inPublic, [PUBLIC, PRIVATE])).toBe(false);
      expect(canEditProject(outside, [PRIVATE])).toBe(false);
      expect(canEditProject(inPublic, [ABROAD])).toBe(false);
      expect(canEditProject(inPublic, [PUBLIC, ABROAD])).toBe(false);
      expect(canEditProject(inPublic, [])).toBe(false);
    });

    it('adds a team to a project only when it may edit the project and sees that team', () => {
      expect(canAddTeamToProject(inPublic, [PUBLIC], PUBLIC)).toBe(role !== 'guest');
      expect(canAddTeamToProject(inPublic, [PUBLIC], PRIVATE)).toBe(false);
      expect(canAddTeamToProject(actor(role, [PUBLIC.id, PRIVATE.id]), [PUBLIC], PRIVATE)).toBe(
        role !== 'guest',
      );
      expect(canAddTeamToProject(inPublic, [PUBLIC], ABROAD)).toBe(false);
      expect(canAddTeamToProject(outside, [PRIVATE], PUBLIC)).toBe(false);
      // A project with a team the person cannot see is not theirs to extend.
      expect(canAddTeamToProject(inPublic, [PUBLIC, PRIVATE], PUBLIC)).toBe(false);
    });

    it('posts a project update as a non-guest who sees every team of the project', () => {
      expect(canPostProjectUpdate(inPublic, [PUBLIC])).toBe(role !== 'guest');
      expect(canPostProjectUpdate(outside, [PRIVATE])).toBe(false);
      expect(canPostProjectUpdate(inPublic, [PUBLIC, PRIVATE])).toBe(false);
      expect(canPostProjectUpdate(actor(role, [PUBLIC.id, PRIVATE.id]), [PUBLIC, PRIVATE])).toBe(
        role !== 'guest',
      );
    });

    it('edits only their own update, and never as a guest', () => {
      expect(canEditProjectUpdate(inPublic, [PUBLIC], { authorId: SELF })).toBe(role !== 'guest');
      expect(canEditProjectUpdate(inPublic, [PUBLIC], { authorId: OTHER })).toBe(false);
      expect(canEditProjectUpdate(outside, [PRIVATE], { authorId: SELF })).toBe(false);
      expect(canEditProjectUpdate(inPublic, [PUBLIC, PRIVATE], { authorId: SELF })).toBe(false);
      expect(
        canEditProjectUpdate(actor(role, [PUBLIC.id, PRIVATE.id]), [PUBLIC, PRIVATE], {
          authorId: SELF,
        }),
      ).toBe(role !== 'guest');
    });

    it('deletes their own update, or any update as an owner or admin who sees the project', () => {
      expect(canDeleteProjectUpdate(inPublic, [PUBLIC], { authorId: SELF })).toBe(true);
      expect(canDeleteProjectUpdate(inPublic, [PUBLIC], { authorId: OTHER })).toBe(isAdmin(role));
      expect(canDeleteProjectUpdate(outside, [PRIVATE], { authorId: OTHER })).toBe(false);
      expect(canDeleteProjectUpdate(outside, [PRIVATE], { authorId: SELF })).toBe(false);
      expect(canDeleteProjectUpdate(inPublic, [ABROAD], { authorId: OTHER })).toBe(false);
    });

    it('sees initiatives as a non-guest, creates them as an owner or admin', () => {
      expect(canSeeInitiative(inPublic)).toBe(role !== 'guest');
      expect(canCreateInitiative(inPublic)).toBe(isAdmin(role));
    });

    it('manages an initiative as an owner or admin, or as its owner when not a guest', () => {
      expect(canManageInitiative(inPublic, { ownerId: OTHER })).toBe(isAdmin(role));
      expect(canManageInitiative(inPublic, { ownerId: null })).toBe(isAdmin(role));
      expect(canManageInitiative(inPublic, { ownerId: SELF })).toBe(role !== 'guest');
    });

    it('reads cycles where the team is visible and manages them as a non-guest', () => {
      for (const t of [PUBLIC, PRIVATE, ABROAD]) {
        expect(canSeeCycle(inPublic, t)).toBe(canSeeTeam(inPublic, t));
        expect(canManageCycle(inPublic, t)).toBe(role !== 'guest' && canSeeTeam(inPublic, t));
        expect(canTriage(inPublic, t)).toBe(role !== 'guest' && canSeeTeam(inPublic, t));
        expect(canConfigureTeamSettings(inPublic, t)).toBe(
          isAdmin(role) && canSeeTeam(inPublic, t),
        );
      }
    });

    it('never lets an owner or admin outside a private team configure it', () => {
      expect(canConfigureTeamSettings(outside, PRIVATE)).toBe(false);
      expect(canManageCycle(outside, PRIVATE)).toBe(false);
      expect(canTriage(outside, PRIVATE)).toBe(false);
    });
  });

  it('knows the planning objects', () => {
    for (const object of [
      'cycle',
      'team_settings',
      'project',
      'project_milestone',
      'project_update',
      'initiative',
      'triage',
    ]) {
      expect(OBJECT_TYPES).toContain(object);
    }
  });
});
