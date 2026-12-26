// Every authenticated endpoint of the API as test data (one case per route and per variant that changes who is
// allowed), and the world those cases are called in: two workspaces, a fresh actor per attempt and fresh targets, so
// attempts that change state (deactivate, delete, revoke, add oneself to a team) never disturb each other.
// The cross-workspace tests and the HTTP rows of the permission matrix both read this file. A new route needs a case
// here, or the coverage test in `cross-workspace.test.ts` fails.
import {
  attachment,
  comment,
  cycle,
  document,
  handoff,
  initiative,
  invite,
  issue,
  issueLink,
  issueRelation,
  issueTemplate,
  label,
  mcpGrant,
  member,
  memberToken,
  project,
  projectMilestone,
  projectTeam,
  projectUpdate,
  savedView,
  team,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import type { Role } from '@torch/shared/permissions';
import { DEFAULT_DISPLAY } from '@torch/shared/views';
import { and, eq } from 'drizzle-orm';
import { type App, createApp } from '../app.ts';
import { createSessionActorResolver } from '../auth/resolver.ts';
import { generateToken, hashToken } from '../auth/tokens.ts';
import type { Db, Orm } from '../db.ts';
import { createFakeStorage, type FakeStorage } from '../files/fake-storage.ts';
import { stagingKeyOf } from '../files/keys.ts';
import { sendHandoff } from '../handoffs/send.ts';
import { createIssue } from '../issues/create-issue.ts';
import { createMemoryMailer } from '../mail/mailer.ts';
import { loadActor, loadClientActor } from '../permissions/load-actor.ts';
import { createServiceAccount, createServiceToken } from '../service-accounts/service.ts';
import { generateSecret } from '../tokens/format.ts';
import { openSession } from './admin-helpers.ts';
import { testBrand } from './auth-app.ts';
import { CYCLE_ENDPOINTS } from './endpoints-cycles.ts';
import { HANDOFF_FILE_ENDPOINTS, handoffFileRows } from './endpoints-handoff-files.ts';
import {
  EMBEDDED_FILE_ENDPOINTS,
  EMBEDDED_FILE_PLACEHOLDERS,
  EMBEDDED_FILE_UNUSED,
  type EmbeddedFileKey,
  embeddedFileRows,
  startImportWorld,
} from './endpoints-import.ts';
import { PROJECT_ENDPOINTS } from './endpoints-projects.ts';
import { TRIAGE_ENDPOINTS } from './endpoints-triage.ts';
import { addMember, createWorkspaceFixture } from './fixtures.ts';
import { testSecrets } from './import-runs.ts';

// ---- the endpoint table ----

/**
 * The ids one attempt calls an endpoint with. `workspaceId` is the workspace in the URL; the targets are real rows of
 * that workspace, created fresh for the attempt when a case uses them (see `idsUsedBy`), so no other attempt has
 * touched them.
 */
export type Ids = {
  workspaceId: string;
  /** The member who makes the call. */
  selfId: string;
  /** Unique per attempt: part of a team key or an email address that no other attempt may use. */
  uid: string;
  /** A public team every role belongs to. */
  teamId: string;
  /** A private team: the owner and the member belong to it, the admin and the guest do not. */
  privateTeamId: string;
  /** A public team whose only member is the owner: the admin and the member see it, the guest does not. */
  ownerOnlyTeamId: string;
  /** One issue of each of those teams, in the same order. */
  issueId: string;
  privateIssueId: string;
  ownerOnlyIssueId: string;
  /**
   * A second issue of each of those teams, new for the attempt (a relation between two issues exists once), and a
   * relation and a link on the first issue of each, also new for the attempt.
   */
  peerIssueId: string;
  privatePeerIssueId: string;
  ownerOnlyPeerIssueId: string;
  relationId: string;
  privateRelationId: string;
  ownerOnlyRelationId: string;
  linkId: string;
  privateLinkId: string;
  ownerOnlyLinkId: string;
  /**
   * An issue of the public team created by the member who makes the call (a guest edits only these), with a relation
   * and a link on it, all new for the attempt. The issues above were created by the workspace owner.
   */
  ownIssueId: string;
  ownRelationId: string;
  ownLinkId: string;
  /** A label of each of the three teams and one of the workspace, and a started workflow state of each team: all new for the attempt. */
  labelId: string;
  privateLabelId: string;
  ownerOnlyLabelId: string;
  workspaceLabelId: string;
  stateId: string;
  privateStateId: string;
  ownerOnlyStateId: string;
  /**
   * A comment on the first issue of the public team: one written by the member who makes the call, and one written by
   * somebody else (the workspace owner). Both new for the attempt.
   */
  commentId: string;
  otherCommentId: string;
  /**
   * Files of each team, on an issue of their own that is new for the attempt (so they never pile up on the shared
   * issue): a pending upload of the member who makes the call, with its object in place and ready to complete, and a
   * ready file of the same member. `otherFileId` is a ready file of the public team uploaded by the workspace owner.
   */
  attachmentId: string;
  privateAttachmentId: string;
  ownerOnlyAttachmentId: string;
  fileId: string;
  privateFileId: string;
  ownerOnlyFileId: string;
  otherFileId: string;
  /** A document of each team, new for the attempt. */
  documentId: string;
  privateDocumentId: string;
  ownerOnlyDocumentId: string;
  /**
   * Saved views, new for the attempt: a shared view of the workspace owner in the public team and one in the private team,
   * a personal view of the workspace owner (nobody else may see it), and a personal view of the member who makes the call.
   */
  sharedViewId: string;
  privateSharedViewId: string;
  otherPersonalViewId: string;
  ownViewId: string;
  /** A template of each team, new for the attempt (the earlier ones of the team are removed first). */
  templateId: string;
  privateTemplateId: string;
  ownerOnlyTemplateId: string;
  /** A member (role `member`) who belongs to all three teams. */
  memberId: string;
  /** A member (role `member`) who belongs to no team. */
  newcomerId: string;
  /** An active admin. */
  adminId: string;
  /** A deactivated member and a deactivated admin. */
  deactivatedId: string;
  deactivatedAdminId: string;
  /** A pending invite for the role `member`, and one for the role `admin`. */
  inviteId: string;
  adminInviteId: string;
  /** A service account of the public team, with one live token, new for the attempt. */
  serviceAccountId: string;
  serviceTokenId: string;
  /** Personal tokens, new for the attempt: a live one of the member who makes the call, and one of another member. */
  personalTokenId: string;
  otherPersonalTokenId: string;
  /** Connections (OAuth grants), new for the attempt: a live one of the member who makes the call, and one of another member. */
  ownConnectionId: string;
  otherConnectionId: string;
  /**
   * Handoffs, new for the attempt. `handoffId` was sent by the member who makes the call to the workspace owner (to the
   * admin, for the owner), released. `incomingHandoffId` was sent to the member who makes the call by somebody else,
   * released. `strangerHandoffId` is between two other people, released. `unreleasedHandoffId` was sent by the member
   * who makes the call and is still inside its undo window.
   */
  handoffId: string;
  incomingHandoffId: string;
  strangerHandoffId: string;
  unreleasedHandoffId: string;
  /**
   * Files of handoffs (see `endpoints-handoff-files.ts`): a small text file inside each of `handoffId`,
   * `incomingHandoffId` and `strangerHandoffId`; the caller's own staged file (ready) and staged upload (pending, its
   * object waiting at the staging key); and a pending upload of somebody else.
   */
  handoffFileId: string;
  incomingHandoffFileId: string;
  strangerHandoffFileId: string;
  stagedFileId: string;
  pendingStagedFileId: string;
  otherStagedFileId: string;
  /**
   * Cycles, new for the attempt: an active one of the public team and one of the private team, and a completed one of
   * the public team.
   */
  cycleId: string;
  privateCycleId: string;
  completedCycleId: string;
  /**
   * Projects, new for the attempt, created by the workspace owner: one of the public team (every role belongs to it),
   * one whose only team is the private one, and a mixed one of the owner-only public team and the private team.
   */
  projectId: string;
  privateOnlyProjectId: string;
  mixedProjectId: string;
  /** A milestone of `projectId`; a project update of the workspace owner and one of the member who makes the call, both on it. */
  milestoneId: string;
  projectUpdateId: string;
  ownProjectUpdateId: string;
  /** An initiative of the workspace, and a document of the public team that belongs to `projectId`. */
  initiativeId: string;
  projectDocumentId: string;
  /**
   * An issue of each of the three teams that sits in the team's triage state, made by the workspace owner and new for
   * the attempt (a triage action takes it out of the queue).
   */
  triageIssueId: string;
  privateTriageIssueId: string;
  ownerOnlyTriageIssueId: string;
} & Record<EmbeddedFileKey, string>; // files embedded in texts: see `endpoints-import.ts`

export type EndpointCase = {
  /** Unique; the key of the hand-written rows in `matrix.test.ts`. */
  name: string;
  method: string;
  /** The URL path. Called with placeholder ids it gives the route pattern the server registers. */
  path(ids: Ids): string;
  /** The query string, without the `?`: a string, or a function of the ids. Never part of the route pattern. */
  query?: string | ((ids: Ids) => string);
  /** The JSON body; a function is called with the ids of the attempt (a team key, an email, a target). */
  body?: unknown;
  /**
   * The lowest role that may do this, in the order guest < member < admin < owner; `none` when nobody may (changing
   * one's own role). Roles below it are refused with 403, or with 404 when the object is invisible to them.
   */
  minRole: Role | 'none';
  /** Roles below `minRole` that succeed anyway: the members of a private team. */
  alsoAllowed?: readonly Role[];
  /**
   * Handoffs are private to their parties, whatever the role: a case names how the caller stands to the handoff it
   * acts on. `sender` and `recipient` are allowed to do it, for every role (a guest included). `stranger` means nobody
   * may: the caller is not a party, or is the wrong party for this action, and every role (the owner too) gets 404.
   */
  party?: 'sender' | 'recipient' | 'stranger';
  /** Headers the call carries (an `Idempotency-Key`); a function of the attempt's ids. */
  headers?: (ids: Ids) => Record<string, string>;
  /** What an id of another workspace answers when it is not 404 `not_found` (a recipient that cannot be used). */
  otherIds?: { status: number; error: string };
};

type Rule = Pick<EndpointCase, 'minRole' | 'alsoAllowed'>;

const RANK: Record<Role, number> = { guest: 0, member: 1, admin: 2, owner: 3 };
export const ROLES: readonly Role[] = ['guest', 'member', 'admin', 'owner'];

/** Should `role` succeed on `c`, by the case's own `minRole` and `alsoAllowed`? */
export function succeeds(c: EndpointCase, role: Role): boolean {
  if (c.party) return c.party !== 'stranger';
  if (c.alsoAllowed?.includes(role)) return true;
  return c.minRole !== 'none' && RANK[role] >= RANK[c.minRole];
}

/** The query string of a case for these ids, with its `?`; empty when the case has none. */
export function queryOf(c: EndpointCase, ids: Ids): string {
  const query = typeof c.query === 'function' ? c.query(ids) : c.query;
  return query ? `?${query}` : '';
}

/** The body of a case for these ids. */
export function bodyOf(c: EndpointCase, ids: Ids): unknown {
  return typeof c.body === 'function' ? c.body(ids) : c.body;
}

/**
 * Names that `path` and `body` return as route parameters, so `c.path(PLACEHOLDER_IDS)` is the pattern the app
 * registers (`/api/w/:workspaceId/teams/:teamId/members`). Parameter names must match the route definitions.
 */
export const PLACEHOLDER_IDS: Ids = {
  workspaceId: ':workspaceId',
  selfId: ':memberId',
  uid: 'UID',
  teamId: ':teamId',
  privateTeamId: ':teamId',
  ownerOnlyTeamId: ':teamId',
  issueId: ':issueId',
  privateIssueId: ':issueId',
  ownerOnlyIssueId: ':issueId',
  peerIssueId: 'PEER',
  privatePeerIssueId: 'PEER',
  ownerOnlyPeerIssueId: 'PEER',
  relationId: ':relationId',
  privateRelationId: ':relationId',
  ownerOnlyRelationId: ':relationId',
  linkId: ':linkId',
  privateLinkId: ':linkId',
  ownerOnlyLinkId: ':linkId',
  ownIssueId: ':issueId',
  ownRelationId: ':relationId',
  ownLinkId: ':linkId',
  labelId: ':labelId',
  privateLabelId: ':labelId',
  ownerOnlyLabelId: ':labelId',
  workspaceLabelId: ':labelId',
  commentId: ':commentId',
  otherCommentId: ':commentId',
  attachmentId: ':attachmentId',
  privateAttachmentId: ':attachmentId',
  ownerOnlyAttachmentId: ':attachmentId',
  fileId: ':attachmentId',
  privateFileId: ':attachmentId',
  ownerOnlyFileId: ':attachmentId',
  otherFileId: ':attachmentId',
  documentId: ':documentId',
  privateDocumentId: ':documentId',
  ownerOnlyDocumentId: ':documentId',
  stateId: ':stateId',
  privateStateId: ':stateId',
  ownerOnlyStateId: ':stateId',
  sharedViewId: ':viewId',
  privateSharedViewId: ':viewId',
  otherPersonalViewId: ':viewId',
  ownViewId: ':viewId',
  templateId: ':templateId',
  privateTemplateId: ':templateId',
  ownerOnlyTemplateId: ':templateId',
  memberId: ':memberId',
  newcomerId: ':memberId',
  adminId: ':memberId',
  deactivatedId: ':memberId',
  deactivatedAdminId: ':memberId',
  inviteId: ':inviteId',
  adminInviteId: ':inviteId',
  serviceAccountId: ':accountId',
  serviceTokenId: ':tokenId',
  personalTokenId: ':tokenId',
  otherPersonalTokenId: ':tokenId',
  ownConnectionId: ':connectionId',
  otherConnectionId: ':connectionId',
  handoffId: ':handoffId',
  incomingHandoffId: ':handoffId',
  strangerHandoffId: ':handoffId',
  unreleasedHandoffId: ':handoffId',
  handoffFileId: ':fileId',
  incomingHandoffFileId: ':fileId',
  strangerHandoffFileId: ':fileId',
  stagedFileId: ':fileId',
  pendingStagedFileId: ':fileId',
  otherStagedFileId: ':fileId',
  cycleId: ':cycleId',
  privateCycleId: ':cycleId',
  completedCycleId: ':cycleId',
  projectId: ':projectId',
  privateOnlyProjectId: ':projectId',
  mixedProjectId: ':projectId',
  milestoneId: ':milestoneId',
  projectUpdateId: ':updateId',
  ownProjectUpdateId: ':updateId',
  initiativeId: ':initiativeId',
  projectDocumentId: ':documentId',
  triageIssueId: ':issueId',
  privateTriageIssueId: ':issueId',
  ownerOnlyTriageIssueId: ':issueId',
  ...EMBEDDED_FILE_PLACEHOLDERS,
};

/** `METHOD /route/pattern`, the form `listRoutes` entries are compared in. */
export const patternOf = (c: EndpointCase) => `${c.method} ${c.path(PLACEHOLDER_IDS)}`;

/** The ids a case reads, found by calling it with a recording copy of the placeholders. */
export function idsUsedBy(c: EndpointCase): Set<keyof Ids> {
  const used = new Set<keyof Ids>();
  const probe = new Proxy(PLACEHOLDER_IDS, {
    get(target, key, receiver) {
      if (typeof key === 'string') used.add(key as keyof Ids);
      return Reflect.get(target, key, receiver);
    },
  });
  c.path(probe);
  queryOf(c, probe);
  bodyOf(c, probe);
  return used;
}

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;
const sync = (ids: Ids) => `/api/sync/w/${ids.workspaceId}`;
/** The emoji segment of a reaction URL: the route parameter in the pattern, a real (URL-encoded) emoji in a request. */
const emojiSegment = (ids: Ids) =>
  ids.workspaceId === PLACEHOLDER_IDS.workspaceId ? ':emoji' : encodeURIComponent('👍');

type TeamKey = 'teamId' | 'privateTeamId' | 'ownerOnlyTeamId';
type IssueKey = 'issueId' | 'privateIssueId' | 'ownerOnlyIssueId';
type PeerKey = 'peerIssueId' | 'privatePeerIssueId' | 'ownerOnlyPeerIssueId';
type RelationKey = 'relationId' | 'privateRelationId' | 'ownerOnlyRelationId';
type LinkKey = 'linkId' | 'privateLinkId' | 'ownerOnlyLinkId';
type LabelKey = 'labelId' | 'privateLabelId' | 'ownerOnlyLabelId';
type StateKey = 'stateId' | 'privateStateId' | 'ownerOnlyStateId';
type AttachmentKey = 'attachmentId' | 'privateAttachmentId' | 'ownerOnlyAttachmentId';
type FileKey = 'fileId' | 'privateFileId' | 'ownerOnlyFileId';
type DocumentKey = 'documentId' | 'privateDocumentId' | 'ownerOnlyDocumentId';
type TemplateKey = 'templateId' | 'privateTemplateId' | 'ownerOnlyTemplateId';

type HandoffKey = 'handoffId' | 'incomingHandoffId' | 'strangerHandoffId' | 'unreleasedHandoffId';
type HandoffParty = NonNullable<EndpointCase['party']>;

/** The eight routes that act on one handoff, with how each kind of caller stands to it. */
const HANDOFF_ROUTES: readonly {
  route: string;
  method: string;
  suffix: string;
  body?: unknown;
  parties: readonly (readonly [string, HandoffKey, HandoffParty])[];
}[] = [
  {
    route: 'get',
    method: 'GET',
    suffix: '',
    parties: [
      ['as sender', 'handoffId', 'sender'],
      ['as recipient', 'incomingHandoffId', 'recipient'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
  {
    route: 'take',
    method: 'POST',
    suffix: '/take',
    parties: [
      ['as sender', 'handoffId', 'sender'],
      ['as recipient', 'incomingHandoffId', 'recipient'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
  {
    route: 'thread',
    method: 'GET',
    suffix: '/thread',
    parties: [
      ['as sender', 'handoffId', 'sender'],
      ['as recipient', 'incomingHandoffId', 'recipient'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
  {
    route: 'status',
    method: 'POST',
    suffix: '/status',
    body: { status: 'working' },
    parties: [
      ['as recipient', 'incomingHandoffId', 'recipient'],
      ['as sender, not allowed', 'handoffId', 'stranger'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
  {
    route: 'nudge',
    method: 'POST',
    suffix: '/nudge',
    body: {},
    parties: [
      ['as sender', 'handoffId', 'sender'],
      ['as recipient, not allowed', 'incomingHandoffId', 'stranger'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
  {
    route: 'cancel',
    method: 'POST',
    suffix: '/cancel',
    parties: [
      ['as sender', 'handoffId', 'sender'],
      ['as recipient, not allowed', 'incomingHandoffId', 'stranger'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
  {
    route: 'close for',
    method: 'POST',
    suffix: '/close',
    body: {},
    parties: [
      ['as sender', 'handoffId', 'sender'],
      ['as recipient, not allowed', 'incomingHandoffId', 'stranger'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
  {
    route: 'undo send',
    method: 'POST',
    suffix: '/undo',
    parties: [
      ['as sender', 'unreleasedHandoffId', 'sender'],
      ['as recipient, not allowed', 'incomingHandoffId', 'stranger'],
      ['not a party', 'strangerHandoffId', 'stranger'],
    ],
  },
];

/**
 * The three teams of a world with who may see (and edit the issues of) each and who may manage it, as the rules say:
 * a team is visible to everybody but a guest who is not in it, a private team only to its members (an owner or admin
 * who is not in it sees only the directory), and only an owner or admin manages a team they can see.
 */
const TEAMS: readonly {
  team: TeamKey;
  issue: IssueKey;
  peer: PeerKey;
  relation: RelationKey;
  link: LinkKey;
  teamLabel: LabelKey;
  state: StateKey;
  attachment: AttachmentKey;
  file: FileKey;
  document: DocumentKey;
  template: TemplateKey;
  label: string;
  see: Rule;
  /**
   * Who may edit an issue of the team that the workspace owner created (update, archive, relations, links, other
   * people as subscribers): everybody who sees the team but a guest, who edits only the issues they created.
   */
  edit: Rule;
  manage: Rule;
  /** Who may define a label of the team: anybody but a guest who sees the team. */
  defineLabel: Rule;
  /** Who may create, edit and archive the team's documents: anybody but a guest who sees the team. */
  editDocuments: Rule;
}[] = [
  {
    team: 'teamId',
    issue: 'issueId',
    peer: 'peerIssueId',
    relation: 'relationId',
    link: 'linkId',
    teamLabel: 'labelId',
    state: 'stateId',
    attachment: 'attachmentId',
    file: 'fileId',
    document: 'documentId',
    template: 'templateId',
    label: 'public team',
    see: { minRole: 'guest' },
    edit: { minRole: 'member' },
    manage: { minRole: 'admin' },
    defineLabel: { minRole: 'member' },
    editDocuments: { minRole: 'member' },
  },
  {
    team: 'privateTeamId',
    issue: 'privateIssueId',
    peer: 'privatePeerIssueId',
    relation: 'privateRelationId',
    link: 'privateLinkId',
    teamLabel: 'privateLabelId',
    state: 'privateStateId',
    attachment: 'privateAttachmentId',
    file: 'privateFileId',
    document: 'privateDocumentId',
    template: 'privateTemplateId',
    label: 'private team',
    see: { minRole: 'owner', alsoAllowed: ['member'] },
    edit: { minRole: 'owner', alsoAllowed: ['member'] },
    manage: { minRole: 'owner' },
    defineLabel: { minRole: 'owner', alsoAllowed: ['member'] },
    editDocuments: { minRole: 'owner', alsoAllowed: ['member'] },
  },
  {
    team: 'ownerOnlyTeamId',
    issue: 'ownerOnlyIssueId',
    peer: 'ownerOnlyPeerIssueId',
    relation: 'ownerOnlyRelationId',
    link: 'ownerOnlyLinkId',
    teamLabel: 'ownerOnlyLabelId',
    state: 'ownerOnlyStateId',
    attachment: 'ownerOnlyAttachmentId',
    file: 'ownerOnlyFileId',
    document: 'ownerOnlyDocumentId',
    template: 'ownerOnlyTemplateId',
    label: 'public team with the owner only',
    see: { minRole: 'member' },
    edit: { minRole: 'member' },
    manage: { minRole: 'admin' },
    defineLabel: { minRole: 'member' },
    editDocuments: { minRole: 'member' },
  },
];

/** The body that creates a saved view in `teamId`, with a name no other attempt uses. */
const viewBody = (teamId: string, shared: boolean) => ({
  name: 'Created view',
  teamId,
  filters: { priority: [1] },
  display: DEFAULT_DISPLAY,
  shared,
});

/** Every authenticated route under `/api/w` and `/api/sync/w`. A new route appends its cases here. */
export const ENDPOINTS: EndpointCase[] = [
  // ---- members and the caller's own profile ----
  { name: 'members: list', method: 'GET', path: (ids) => `${api(ids)}/members`, minRole: 'admin' },
  {
    name: 'members: change role, member to guest',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/members/${ids.memberId}`,
    body: { role: 'guest' },
    minRole: 'admin',
  },
  {
    name: 'members: change role, member to admin',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/members/${ids.memberId}`,
    body: { role: 'admin' },
    minRole: 'owner',
  },
  {
    name: 'members: change role, admin to member',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/members/${ids.adminId}`,
    body: { role: 'member' },
    minRole: 'owner',
  },
  {
    name: 'members: change own role',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/members/${ids.selfId}`,
    body: { role: 'member' },
    minRole: 'none',
  },
  {
    name: 'members: deactivate a member',
    method: 'POST',
    path: (ids) => `${api(ids)}/members/${ids.memberId}/deactivate`,
    minRole: 'admin',
  },
  {
    name: 'members: deactivate an admin',
    method: 'POST',
    path: (ids) => `${api(ids)}/members/${ids.adminId}/deactivate`,
    minRole: 'owner',
  },
  {
    name: 'members: deactivate oneself',
    method: 'POST',
    path: (ids) => `${api(ids)}/members/${ids.selfId}/deactivate`,
    minRole: 'none',
  },
  {
    name: 'members: reactivate a member',
    method: 'POST',
    path: (ids) => `${api(ids)}/members/${ids.deactivatedId}/reactivate`,
    minRole: 'admin',
  },
  {
    name: 'members: reactivate an admin',
    method: 'POST',
    path: (ids) => `${api(ids)}/members/${ids.deactivatedAdminId}/reactivate`,
    minRole: 'owner',
  },
  {
    name: 'profile: edit own profile',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/me`,
    body: { name: 'New Name' },
    minRole: 'guest',
  },

  // ---- service accounts and their tokens (owners and admins; a private team is listed only by someone who sees it) ----
  {
    name: 'service accounts: list',
    method: 'GET',
    path: (ids) => `${api(ids)}/service-accounts`,
    minRole: 'admin',
  },
  {
    name: 'service accounts: create',
    method: 'POST',
    path: (ids) => `${api(ids)}/service-accounts`,
    body: (ids: Ids) => ({ name: `Importer ${ids.uid}`, teamIds: [ids.teamId] }),
    minRole: 'admin',
  },
  {
    name: 'service accounts: create (private team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/service-accounts`,
    body: (ids: Ids) => ({ name: `Importer ${ids.uid}`, teamIds: [ids.privateTeamId] }),
    minRole: 'owner',
  },
  {
    name: 'service accounts: change teams',
    method: 'PUT',
    path: (ids) => `${api(ids)}/service-accounts/${ids.serviceAccountId}/teams`,
    body: (ids: Ids) => ({ teamIds: [ids.teamId] }),
    minRole: 'admin',
  },
  {
    name: 'service accounts: make a token',
    method: 'POST',
    path: (ids) => `${api(ids)}/service-accounts/${ids.serviceAccountId}/tokens`,
    body: { name: 'Rotation' },
    minRole: 'admin',
  },
  {
    name: 'service accounts: revoke a token',
    method: 'DELETE',
    path: (ids) =>
      `${api(ids)}/service-accounts/${ids.serviceAccountId}/tokens/${ids.serviceTokenId}`,
    minRole: 'admin',
  },
  {
    name: 'service accounts: deactivate',
    method: 'POST',
    path: (ids) => `${api(ids)}/service-accounts/${ids.serviceAccountId}/deactivate`,
    minRole: 'admin',
  },

  // ---- connected clients: a person's own tokens and connections, whatever the role; every member's for an admin ----
  {
    name: 'mcp access: list',
    method: 'GET',
    path: (ids) => `${api(ids)}/mcp/access`,
    minRole: 'guest',
  },
  {
    name: 'mcp access: list every member',
    method: 'GET',
    path: (ids) => `${api(ids)}/mcp/access`,
    query: 'all=1',
    minRole: 'admin',
  },
  {
    name: "mcp access: list one member's",
    method: 'GET',
    path: (ids) => `${api(ids)}/mcp/access`,
    query: (ids) => `member=${ids.newcomerId}`,
    minRole: 'admin',
  },
  {
    name: 'mcp tokens: make a token',
    method: 'POST',
    path: (ids) => `${api(ids)}/mcp/tokens`,
    body: { name: 'Endpoint table', scopes: ['read'] },
    minRole: 'guest',
  },
  {
    name: 'mcp tokens: revoke (own)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/mcp/tokens/${ids.personalTokenId}`,
    minRole: 'guest',
  },
  {
    name: 'mcp calls: list (own history)',
    method: 'GET',
    path: (ids) => `${api(ids)}/mcp/calls`,
    minRole: 'guest',
  },
  {
    name: "mcp tokens: revoke (another member's)",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/mcp/tokens/${ids.otherPersonalTokenId}`,
    minRole: 'admin',
  },
  {
    name: 'mcp connections: revoke (own)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/mcp/connections/${ids.ownConnectionId}`,
    minRole: 'guest',
  },
  {
    name: "mcp connections: revoke (another member's)",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/mcp/connections/${ids.otherConnectionId}`,
    minRole: 'admin',
  },
  {
    name: 'mcp status',
    method: 'GET',
    path: (ids) => `${api(ids)}/mcp/status`,
    minRole: 'guest',
  },

  // ---- teams: create, edit, the people of a team, the private-team directory ----
  {
    name: 'teams: create',
    method: 'POST',
    path: (ids) => `${api(ids)}/teams`,
    body: (ids: Ids) => ({ key: `T${ids.uid}`, name: 'Created team' }),
    minRole: 'admin',
  },
  ...TEAMS.flatMap(({ team: key, label, manage }): EndpointCase[] => [
    {
      name: `teams: rename (${label})`,
      method: 'PATCH',
      path: (ids) => `${api(ids)}/teams/${ids[key]}`,
      body: { name: 'Renamed team' },
      ...manage,
    },
    {
      name: `teams: add a member (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/teams/${ids[key]}/members`,
      body: (ids: Ids) => ({ memberId: ids.newcomerId }),
      ...manage,
    },
    {
      name: `teams: remove a member (${label})`,
      method: 'DELETE',
      path: (ids) => `${api(ids)}/teams/${ids[key]}/members/${ids.memberId}`,
      ...manage,
    },
  ]),
  // The planning settings of a team: everybody who sees the team reads them, an owner or admin who sees it changes them.
  ...TEAMS.flatMap(({ team: key, label, see, manage }): EndpointCase[] => [
    {
      name: `team settings: read (${label})`,
      method: 'GET',
      path: (ids) => `${api(ids)}/teams/${ids[key]}/settings`,
      ...see,
    },
    {
      name: `team settings: change (${label})`,
      method: 'PATCH',
      path: (ids) => `${api(ids)}/teams/${ids[key]}/settings`,
      body: { cycleWeeks: 3 },
      ...manage,
    },
  ]),
  {
    // An owner or admin may join any team of the workspace, a private one they cannot see included.
    name: 'teams: add oneself (private team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/teams/${ids.privateTeamId}/members`,
    body: (ids: Ids) => ({ memberId: ids.selfId }),
    minRole: 'admin',
  },
  {
    name: 'teams: private team directory',
    method: 'GET',
    path: (ids) => `${api(ids)}/admin/teams`,
    minRole: 'admin',
  },

  // ---- invites ----
  { name: 'invites: list', method: 'GET', path: (ids) => `${api(ids)}/invites`, minRole: 'admin' },
  {
    name: 'invites: create (member role)',
    method: 'POST',
    path: (ids) => `${api(ids)}/invites`,
    body: (ids: Ids) => ({
      email: `invitee-${ids.uid.toLowerCase()}@example.test`,
      role: 'member',
      teamIds: [],
    }),
    minRole: 'admin',
  },
  {
    name: 'invites: create (guest role, into a public team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/invites`,
    body: (ids: Ids) => ({
      email: `invitee-${ids.uid.toLowerCase()}@example.test`,
      role: 'guest',
      teamIds: [ids.teamId],
    }),
    minRole: 'admin',
  },
  {
    name: 'invites: create (admin role)',
    method: 'POST',
    path: (ids) => `${api(ids)}/invites`,
    body: (ids: Ids) => ({
      email: `invitee-${ids.uid.toLowerCase()}@example.test`,
      role: 'admin',
      teamIds: [],
    }),
    minRole: 'owner',
  },
  {
    name: 'invites: create (member role, into a private team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/invites`,
    body: (ids: Ids) => ({
      email: `invitee-${ids.uid.toLowerCase()}@example.test`,
      role: 'member',
      teamIds: [ids.privateTeamId],
    }),
    minRole: 'owner',
  },
  {
    name: 'invites: resend (member role)',
    method: 'POST',
    path: (ids) => `${api(ids)}/invites/${ids.inviteId}/resend`,
    minRole: 'admin',
  },
  {
    name: 'invites: resend (admin role)',
    method: 'POST',
    path: (ids) => `${api(ids)}/invites/${ids.adminInviteId}/resend`,
    minRole: 'owner',
  },
  {
    name: 'invites: revoke (member role)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/invites/${ids.inviteId}`,
    minRole: 'admin',
  },
  {
    name: 'invites: revoke (admin role)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/invites/${ids.adminInviteId}`,
    minRole: 'owner',
  },

  // ---- the issue mutation ----
  { name: 'issues: list', method: 'GET', path: (ids) => `${api(ids)}/issues`, minRole: 'guest' },
  // A guest edits only the issues they created: on the issues of the workspace owner they get 403 where they see the team.
  ...TEAMS.map(
    ({ issue: key, label, edit }): EndpointCase => ({
      name: `issues: update (${label})`,
      method: 'PATCH',
      path: (ids) => `${api(ids)}/issues/${ids[key]}`,
      body: { title: 'Edited title' },
      ...edit,
    }),
  ),

  ...TEAMS.flatMap(({ issue: key, label, edit }): EndpointCase[] =>
    (['archive', 'unarchive'] as const).map((action) => ({
      name: `issues: ${action} (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/${action}`,
      ...edit,
    })),
  ),

  // The same writes on an issue the caller created themself: every role that sees the team does them.
  {
    name: 'issues: update (own issue)',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/issues/${ids.ownIssueId}`,
    body: { title: 'Edited title' },
    minRole: 'guest',
  },
  ...(['archive', 'unarchive'] as const).map(
    (action): EndpointCase => ({
      name: `issues: ${action} (own issue)`,
      method: 'POST',
      path: (ids) => `${api(ids)}/issues/${ids.ownIssueId}/${action}`,
      minRole: 'guest',
    }),
  ),

  ...TEAMS.map(
    ({ team: key, label, see }): EndpointCase => ({
      name: `issues: create (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/issues`,
      body: (ids: Ids) => ({ teamId: ids[key], title: `Created ${ids.uid}` }),
      ...see,
    }),
  ),

  // ---- search: finding an issue is seeing it, so the visibility of its team ----
  {
    name: 'search: all teams',
    method: 'GET',
    path: (ids) => `${api(ids)}/search`,
    query: 'q=plan',
    minRole: 'guest',
  },
  ...TEAMS.map(
    ({ team: key, label, see }): EndpointCase => ({
      name: `search: ${label}`,
      method: 'GET',
      path: (ids) => `${api(ids)}/search`,
      query: (ids: Ids) => `q=plan&teamId=${ids[key]}`,
      ...see,
    }),
  ),

  // ---- mention candidates: the people of a team, asked by somebody who sees the team ----
  ...TEAMS.map(
    ({ team: key, label, see }): EndpointCase => ({
      name: `mentions: ${label}`,
      method: 'GET',
      path: (ids) => `${api(ids)}/teams/${ids[key]}/mention-candidates`,
      ...see,
    }),
  ),

  // ---- relations, subscribers and links: they follow the issue's team ----
  ...TEAMS.flatMap(({ issue: key, peer, relation, link, label, see, edit }): EndpointCase[] => [
    {
      name: `issues: list relations (${label})`,
      method: 'GET',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/relations`,
      ...see,
    },
    {
      name: `issues: add relation (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/relations`,
      body: (ids: Ids) => ({ relatedIssueId: ids[peer], type: 'blocks' }),
      ...edit,
    },
    {
      name: `issues: remove relation (${label})`,
      method: 'DELETE',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/relations/${ids[relation]}`,
      ...edit,
    },
    {
      name: `issues: subscribe (${label})`,
      method: 'PUT',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/subscribers/${ids.selfId}`,
      ...see,
    },
    {
      name: `issues: unsubscribe (${label})`,
      method: 'DELETE',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/subscribers/${ids.selfId}`,
      ...see,
    },
    {
      name: `issues: add link (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/links`,
      body: (ids: Ids) => ({ url: `https://example.test/${ids.uid}` }),
      ...edit,
    },
    {
      name: `issues: remove link (${label})`,
      method: 'DELETE',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/links/${ids[link]}`,
      ...edit,
    },
  ]),

  // Another person as a subscriber is an edit of the issue (following oneself, above, is not).
  ...(
    [
      ['add', 'PUT', 'public team', 'issueId', { minRole: 'member' }],
      ['remove', 'DELETE', 'public team', 'issueId', { minRole: 'member' }],
      ['add', 'PUT', 'own issue', 'ownIssueId', { minRole: 'guest' }],
      ['remove', 'DELETE', 'own issue', 'ownIssueId', { minRole: 'guest' }],
    ] as const
  ).map(
    ([action, method, label, key, rule]): EndpointCase => ({
      name: `issues: ${action} subscriber (${label})`,
      method,
      path: (ids) => `${api(ids)}/issues/${ids[key]}/subscribers/${ids.memberId}`,
      ...rule,
    }),
  ),

  // Relations and links on an issue the caller created themself: every role that sees the team does them.
  {
    name: 'issues: add relation (own issue)',
    method: 'POST',
    path: (ids) => `${api(ids)}/issues/${ids.ownIssueId}/relations`,
    body: (ids: Ids) => ({ relatedIssueId: ids.peerIssueId, type: 'blocks' }),
    minRole: 'guest',
  },
  {
    name: 'issues: remove relation (own issue)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/issues/${ids.ownIssueId}/relations/${ids.ownRelationId}`,
    minRole: 'guest',
  },
  {
    name: 'issues: add link (own issue)',
    method: 'POST',
    path: (ids) => `${api(ids)}/issues/${ids.ownIssueId}/links`,
    body: (ids: Ids) => ({ url: `https://example.test/${ids.uid}` }),
    minRole: 'guest',
  },
  {
    name: 'issues: remove link (own issue)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/issues/${ids.ownIssueId}/links/${ids.ownLinkId}`,
    minRole: 'guest',
  },

  // ---- comments: they follow the issue's team; the author edits, the author or an admin deletes ----
  ...TEAMS.flatMap(({ issue: key, label, see }): EndpointCase[] => [
    {
      name: `comments: list (${label})`,
      method: 'GET',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/comments`,
      ...see,
    },
    {
      name: `comments: create (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/comments`,
      body: (ids: Ids) => ({ body: `Comment ${ids.uid}` }),
      ...see,
    },
  ]),
  {
    name: 'comments: edit own (public team)',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/comments/${ids.commentId}`,
    body: { body: 'Edited text' },
    minRole: 'guest',
  },
  {
    name: "comments: edit other's (public team)",
    method: 'PATCH',
    path: (ids) => `${api(ids)}/comments/${ids.otherCommentId}`,
    body: { body: 'Edited text' },
    minRole: 'none',
  },
  {
    name: 'comments: delete own (public team)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/comments/${ids.commentId}`,
    minRole: 'guest',
  },
  {
    name: "comments: delete other's (public team)",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/comments/${ids.otherCommentId}`,
    minRole: 'admin',
  },
  {
    name: 'comments: resolve (public team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/comments/${ids.commentId}/resolve`,
    minRole: 'guest',
  },
  {
    name: 'comments: unresolve (public team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/comments/${ids.commentId}/unresolve`,
    minRole: 'guest',
  },
  {
    name: 'comments: react (public team)',
    method: 'PUT',
    path: (ids) => `${api(ids)}/comments/${ids.commentId}/reactions/${emojiSegment(ids)}`,
    minRole: 'guest',
  },
  {
    name: 'comments: unreact (public team)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/comments/${ids.commentId}/reactions/${emojiSegment(ids)}`,
    minRole: 'guest',
  },
  {
    name: 'comments: history (public team)',
    method: 'GET',
    path: (ids) => `${api(ids)}/comments/${ids.commentId}/history`,
    minRole: 'guest',
  },

  // ---- attachments: they follow the issue's team; the uploader (or anybody but a guest) removes ----
  ...TEAMS.flatMap(({ issue: key, attachment: pending, file, label, see }): EndpointCase[] => [
    {
      name: `attachments: init (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/attachments`,
      body: (ids: Ids) => ({ fileName: `f-${ids.uid}.png`, contentType: 'image/png', size: 64 }),
      ...see,
    },
    {
      name: `attachments: list (${label})`,
      method: 'GET',
      path: (ids) => `${api(ids)}/issues/${ids[key]}/attachments`,
      ...see,
    },
    {
      name: `attachments: complete (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/attachments/${ids[pending]}/complete`,
      ...see,
    },
    {
      name: `attachments: read (${label})`,
      method: 'GET',
      path: (ids) => `${api(ids)}/attachments/${ids[file]}/file`,
      ...see,
    },
    {
      name: `attachments: remove (${label})`,
      method: 'DELETE',
      path: (ids) => `${api(ids)}/attachments/${ids[file]}`,
      ...see,
    },
  ]),
  {
    name: "attachments: remove other's (public team)",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/attachments/${ids.otherFileId}`,
    minRole: 'member',
  },

  // ---- team documents: everybody who sees the team reads; anybody but a guest writes ----
  ...TEAMS.flatMap(
    ({ team: teamKey, document: doc, label, see, editDocuments }): EndpointCase[] => [
      {
        name: `documents: list (${label})`,
        method: 'GET',
        path: (ids) => `${api(ids)}/teams/${ids[teamKey]}/documents`,
        ...see,
      },
      {
        name: `documents: create (${label})`,
        method: 'POST',
        path: (ids) => `${api(ids)}/teams/${ids[teamKey]}/documents`,
        body: (ids: Ids) => ({ title: `Document ${ids.uid}`, body: 'Text' }),
        ...editDocuments,
      },
      {
        name: `documents: get (${label})`,
        method: 'GET',
        path: (ids) => `${api(ids)}/documents/${ids[doc]}`,
        ...see,
      },
      {
        name: `documents: update (${label})`,
        method: 'PATCH',
        path: (ids) => `${api(ids)}/documents/${ids[doc]}`,
        body: { title: 'Edited title' },
        ...editDocuments,
      },
      {
        name: `documents: archive (${label})`,
        method: 'POST',
        path: (ids) => `${api(ids)}/documents/${ids[doc]}/archive`,
        ...editDocuments,
      },
      {
        name: `documents: unarchive (${label})`,
        method: 'POST',
        path: (ids) => `${api(ids)}/documents/${ids[doc]}/unarchive`,
        ...editDocuments,
      },
      {
        name: `documents: revisions (${label})`,
        method: 'GET',
        path: (ids) => `${api(ids)}/documents/${ids[doc]}/revisions`,
        ...see,
      },
    ],
  ),

  // ---- saved views: personal ones belong to their owner, shared ones to everybody who sees the team ----
  { name: 'views: list', method: 'GET', path: (ids) => `${api(ids)}/views`, minRole: 'guest' },
  ...TEAMS.flatMap(({ team: key, label, see }): EndpointCase[] => [
    {
      name: `views: create personal (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/views`,
      body: (ids: Ids) => viewBody(ids[key], false),
      ...see,
    },
  ]),
  {
    name: 'views: create shared (public team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/views`,
    body: (ids: Ids) => viewBody(ids.teamId, true),
    minRole: 'member',
  },
  {
    name: 'views: create shared (private team)',
    method: 'POST',
    path: (ids) => `${api(ids)}/views`,
    body: (ids: Ids) => viewBody(ids.privateTeamId, true),
    minRole: 'owner',
    alsoAllowed: ['member'],
  },
  {
    name: 'views: update own personal view',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/views/${ids.ownViewId}`,
    body: { name: 'Renamed' },
    minRole: 'guest',
  },
  {
    name: "views: update another person's shared view",
    method: 'PATCH',
    path: (ids) => `${api(ids)}/views/${ids.sharedViewId}`,
    body: { name: 'Renamed' },
    minRole: 'admin',
  },
  {
    name: "views: update another person's shared view (private team)",
    method: 'PATCH',
    path: (ids) => `${api(ids)}/views/${ids.privateSharedViewId}`,
    body: { name: 'Renamed' },
    minRole: 'owner',
  },
  {
    name: "views: update another person's personal view",
    method: 'PATCH',
    path: (ids) => `${api(ids)}/views/${ids.otherPersonalViewId}`,
    body: { name: 'Renamed' },
    minRole: 'none',
  },
  {
    name: 'views: delete own personal view',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/views/${ids.ownViewId}`,
    minRole: 'guest',
  },
  {
    name: "views: delete another person's shared view",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/views/${ids.sharedViewId}`,
    minRole: 'admin',
  },
  {
    name: "views: delete another person's shared view (private team)",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/views/${ids.privateSharedViewId}`,
    minRole: 'owner',
  },
  {
    name: "views: delete another person's personal view",
    method: 'DELETE',
    path: (ids) => `${api(ids)}/views/${ids.otherPersonalViewId}`,
    minRole: 'none',
  },

  // ---- issue templates: everybody who sees the team reads them, owners and admins who see it write them ----
  {
    name: 'templates: list',
    method: 'GET',
    path: (ids) => `${api(ids)}/templates`,
    minRole: 'guest',
  },
  ...TEAMS.flatMap(({ team: key, template: templateKey, label, see, manage }): EndpointCase[] => [
    {
      name: `templates: list (${label})`,
      method: 'GET',
      path: (ids) => `${api(ids)}/templates`,
      query: (ids: Ids) => `teamId=${ids[key]}`,
      ...see,
    },
    {
      name: `templates: create (${label})`,
      method: 'POST',
      path: (ids) => `${api(ids)}/templates`,
      body: (ids: Ids) => ({ name: `Template ${ids.uid}`, teamId: ids[key], fields: {} }),
      ...manage,
    },
    {
      name: `templates: update (${label})`,
      method: 'PATCH',
      path: (ids) => `${api(ids)}/templates/${ids[templateKey]}`,
      body: { name: 'Renamed' },
      ...manage,
    },
    {
      name: `templates: delete (${label})`,
      method: 'DELETE',
      path: (ids) => `${api(ids)}/templates/${ids[templateKey]}`,
      ...manage,
    },
  ]),

  // ---- labels and workflow states ----
  { name: 'labels: list', method: 'GET', path: (ids) => `${api(ids)}/labels`, minRole: 'guest' },
  {
    name: 'labels: create (workspace)',
    method: 'POST',
    path: (ids) => `${api(ids)}/labels`,
    body: (ids: Ids) => ({ name: `W${ids.uid}`, color: '#336699' }),
    minRole: 'admin',
  },
  {
    name: 'labels: update (workspace)',
    method: 'PATCH',
    path: (ids) => `${api(ids)}/labels/${ids.workspaceLabelId}`,
    body: { color: '#112233' },
    minRole: 'admin',
  },
  {
    name: 'labels: archive (workspace)',
    method: 'POST',
    path: (ids) => `${api(ids)}/labels/${ids.workspaceLabelId}/archive`,
    minRole: 'admin',
  },
  ...TEAMS.flatMap(
    ({ team: key, teamLabel, state, label, see, manage, defineLabel }): EndpointCase[] => [
      {
        name: `labels: create (${label})`,
        method: 'POST',
        path: (ids) => `${api(ids)}/labels`,
        body: (ids: Ids) => ({ name: `T${ids.uid}`, color: '#336699', teamId: ids[key] }),
        ...defineLabel,
      },
      {
        name: `labels: update (${label})`,
        method: 'PATCH',
        path: (ids) => `${api(ids)}/labels/${ids[teamLabel]}`,
        body: { color: '#112233' },
        ...defineLabel,
      },
      {
        name: `labels: archive (${label})`,
        method: 'POST',
        path: (ids) => `${api(ids)}/labels/${ids[teamLabel]}/archive`,
        ...defineLabel,
      },
      {
        name: `workflow states: list (${label})`,
        method: 'GET',
        path: (ids) => `${api(ids)}/teams/${ids[key]}/workflow-states`,
        ...see,
      },
      {
        name: `workflow states: create (${label})`,
        method: 'POST',
        path: (ids) => `${api(ids)}/teams/${ids[key]}/workflow-states`,
        body: (ids: Ids) => ({ name: `State ${ids.uid}`, type: 'started' }),
        ...manage,
      },
      {
        name: `workflow states: update (${label})`,
        method: 'PATCH',
        path: (ids) => `${api(ids)}/teams/${ids[key]}/workflow-states/${ids[state]}`,
        body: { color: '#112233' },
        ...manage,
      },
      {
        name: `workflow states: archive (${label})`,
        method: 'POST',
        path: (ids) => `${api(ids)}/teams/${ids[key]}/workflow-states/${ids[state]}/archive`,
        body: {},
        ...manage,
      },
    ],
  ),

  // ---- sync shapes ----
  { name: 'sync: teams', method: 'GET', path: (ids) => `${sync(ids)}/teams`, minRole: 'guest' },
  { name: 'sync: members', method: 'GET', path: (ids) => `${sync(ids)}/members`, minRole: 'guest' },
  {
    name: 'sync: own team memberships',
    method: 'GET',
    path: (ids) => `${sync(ids)}/me/team-memberships`,
    minRole: 'guest',
  },
  // The one cross-team shape: the actor's own issues of every team they can see. Everybody reads it; what it holds
  // is decided per request from the teams the actor can see.
  {
    name: 'sync: my issues',
    method: 'GET',
    path: (ids) => `${sync(ids)}/my-issues`,
    minRole: 'guest',
  },
  ...TEAMS.flatMap(({ team: key, label, see }): EndpointCase[] => [
    {
      name: `sync: issues (${label})`,
      method: 'GET',
      path: (ids) => `${sync(ids)}/teams/${ids[key]}/issues`,
      ...see,
    },
    {
      name: `sync: workflow states (${label})`,
      method: 'GET',
      path: (ids) => `${sync(ids)}/teams/${ids[key]}/workflow-states`,
      ...see,
    },
    {
      name: `sync: team members (${label})`,
      method: 'GET',
      path: (ids) => `${sync(ids)}/teams/${ids[key]}/members`,
      ...see,
    },
  ]),
  // The issue model's own shapes: per team (the same visibility as the team), the workspace's labels (everybody), and
  // per opened issue (the visibility of the issue's team).
  {
    name: 'sync: workspace labels',
    method: 'GET',
    path: (ids) => `${sync(ids)}/workspace-labels`,
    minRole: 'guest',
  },
  ...TEAMS.flatMap(({ team: key, issue, document: doc, label, see }): EndpointCase[] => [
    {
      name: `sync: team documents (${label})`,
      method: 'GET',
      path: (ids) => `${sync(ids)}/teams/${ids[key]}/documents`,
      ...see,
    },
    {
      name: `sync: document content (${label})`,
      method: 'GET',
      path: (ids) => `${sync(ids)}/documents/${ids[doc]}/content`,
      ...see,
    },
    ...(
      [
        ['labels', 'labels'],
        ['issue labels', 'issue-labels'],
        ['issue subscribers', 'issue-subscribers'],
        ['issue links', 'issue-links'],
        ['issue relations', 'issue-relations'],
        ['cycles', 'cycles'],
      ] as const
    ).map(
      ([title, route]): EndpointCase => ({
        name: `sync: ${title} (${label})`,
        method: 'GET',
        path: (ids) => `${sync(ids)}/teams/${ids[key]}/${route}`,
        ...see,
      }),
    ),
    ...(['detail', 'activity', 'comments', 'attachments'] as const).map(
      (route): EndpointCase => ({
        name: `sync: issue ${route} (${label})`,
        method: 'GET',
        path: (ids) => `${sync(ids)}/issues/${ids[issue]}/${route}`,
        ...see,
      }),
    ),
  ]),
  // Handoffs (P2): private to the sender and the recipients, whatever the role. A case names how the caller stands to
  // the handoff (`party`); a `stranger` case is one nobody may do, and every role, the owner included, gets 404.
  {
    name: 'handoffs: send',
    method: 'POST',
    path: (ids) => `${api(ids)}/handoffs`,
    body: (ids: Ids) => ({
      title: `Hello ${ids.uid}`,
      body: 'Some text',
      recipientIds: [ids.memberId],
    }),
    headers: (ids) => ({ 'idempotency-key': `send-${ids.uid}` }),
    minRole: 'guest',
    // A recipient of another workspace cannot be used: the same answer as one that does not exist.
    otherIds: { status: 422, error: 'invalid_recipient' },
  },
  {
    name: 'handoffs: inbox',
    method: 'GET',
    path: (ids) => `${api(ids)}/handoffs/inbox`,
    minRole: 'guest',
  },
  {
    name: 'handoffs: sent',
    method: 'GET',
    path: (ids) => `${api(ids)}/handoffs/sent`,
    minRole: 'guest',
  },
  ...HANDOFF_ROUTES.flatMap(({ route, method, suffix, body, parties }) =>
    parties.map(
      ([label, key, party]): EndpointCase => ({
        name: `handoffs: ${route} (${label})`,
        method,
        path: (ids) => `${api(ids)}/handoffs/${ids[key]}${suffix}`,
        ...(body === undefined ? {} : { body }),
        minRole: 'guest',
        party,
      }),
    ),
  ),

  ...HANDOFF_FILE_ENDPOINTS,

  // The three read views over people and handoffs (P2): the team list (a guest sees the people they can see), the team
  // load and the period report (not for a guest).
  {
    name: 'handoff views: team list',
    method: 'GET',
    path: (ids) => `${api(ids)}/team`,
    minRole: 'guest',
  },
  {
    name: 'handoff views: team load',
    method: 'GET',
    path: (ids) => `${api(ids)}/team-load`,
    minRole: 'member',
  },
  {
    name: 'handoff views: report',
    method: 'GET',
    path: (ids) => `${api(ids)}/handoff-report`,
    minRole: 'member',
  },

  // Notifications (P2): a person's own, whatever the role. Foreign ids are ignored, never refused, so no case has a
  // 404 for a stranger: what a caller may not see is simply not in their answer.
  {
    name: 'notifications: list',
    method: 'GET',
    path: (ids) => `${api(ids)}/notifications`,
    minRole: 'guest',
  },
  {
    name: 'notifications: count',
    method: 'GET',
    path: (ids) => `${api(ids)}/notifications/count`,
    minRole: 'guest',
  },
  {
    name: 'notifications: mark read',
    method: 'POST',
    path: (ids) => `${api(ids)}/notifications/read`,
    body: { all: true },
    minRole: 'guest',
  },
  {
    name: 'notifications: archive',
    method: 'POST',
    path: (ids) => `${api(ids)}/notifications/archive`,
    body: { ids: ['00000000-0000-4000-8000-00000000f0f0'] },
    minRole: 'guest',
  },
  {
    name: 'notifications: preferences',
    method: 'GET',
    path: (ids) => `${api(ids)}/notification-preferences`,
    minRole: 'guest',
  },
  {
    name: 'notifications: save preferences',
    method: 'PUT',
    path: (ids) => `${api(ids)}/notification-preferences`,
    body: { preferences: [{ kind: 'mention', inApp: true, email: false }] },
    minRole: 'guest',
  },

  // ---- planning: each slice appends its cases to its own module ----
  ...CYCLE_ENDPOINTS,
  ...PROJECT_ENDPOINTS,
  ...TRIAGE_ENDPOINTS,
  ...EMBEDDED_FILE_ENDPOINTS,
];

// ---- the world ----

const UNUSED = '00000000-0000-4000-8000-000000000000';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ORIGIN = 'http://app.example.test';
/** In the body of every fixture handoff: a test scans responses for it to prove a private body did not leak. */
export const HANDOFF_BODY_MARK = 'PRIVATE-HANDOFF-BODY';

/** A workspace of the world: the fixture plus the owner-only public team and one issue per team. */
export type Workspace = {
  workspaceId: string;
  ownerId: string;
  teams: { eng: string; ops: string; pub: string };
  issues: { eng: string; ops: string; pub: string };
};

type TeamName = keyof Workspace['teams'];

/** The teams each role's fresh actor belongs to; it is the layout of the fixture's own members plus the owner-only team. */
const ACTOR_TEAMS: Record<Role, readonly TeamName[]> = {
  owner: ['eng', 'ops', 'pub'],
  admin: ['eng'],
  member: ['eng', 'ops'],
  guest: ['eng'],
};

async function createWorkspace(orm: Orm): Promise<Workspace> {
  const f = await createWorkspaceFixture(orm);
  const workspaceId = f.workspaceId;
  const ownerId = f.members.owner.id;

  const pub = await orm.transaction(async (tx) => {
    const [created] = await tx
      .insert(team)
      .values({
        workspaceId,
        key: 'PUB',
        name: 'Public, owner only',
        private: false,
        issueCounter: 1,
      })
      .returning({ id: team.id });
    if (!created) throw new Error('team insert returned no row');
    const states = await tx
      .insert(workflowState)
      .values(defaultWorkflowStates().map((s) => ({ workspaceId, teamId: created.id, ...s })))
      .returning({ id: workflowState.id, type: workflowState.type });
    const backlog = states.find((s) => s.type === 'backlog');
    if (!backlog) throw new Error('no backlog state');
    await tx.insert(teamMember).values({ workspaceId, teamId: created.id, memberId: ownerId });
    const [first] = await tx
      .insert(issue)
      .values({
        workspaceId,
        teamId: created.id,
        number: 1,
        title: 'PUB issue 1',
        stateId: backlog.id,
        creatorId: ownerId,
      })
      .returning({ id: issue.id });
    if (!first) throw new Error('issue insert returned no row');
    return { teamId: created.id, issueId: first.id };
  });

  const first = (rows: { id: string }[]) => {
    const row = rows[0];
    if (!row) throw new Error('the fixture has no issue');
    return row.id;
  };
  return {
    workspaceId,
    ownerId,
    teams: { eng: f.teams.eng.id, ops: f.teams.ops.id, pub: pub.teamId },
    issues: { eng: first(f.issues.eng), ops: first(f.issues.ops), pub: pub.issueId },
  };
}

let attemptCounter = 0;
/** Six upper-case letters and digits, never repeated in this process: `T` + this is a valid team key. */
const nextUid = () => (++attemptCounter).toString(36).toUpperCase().padStart(6, '0');

export type Attempt = { cookie: string; ids: Ids };

/**
 * A fresh actor of `role` in `ws` with a real session, and fresh targets for the ids in `needs`. Every attempt gets
 * its own people, so one that deactivates, deletes, revokes or joins a team changes nobody else's answer.
 */
export async function newAttempt(
  orm: Orm,
  ws: Workspace,
  role: Role,
  needs: ReadonlySet<keyof Ids>,
  files: FakeStorage,
): Promise<Attempt> {
  const { workspaceId } = ws;
  const actor = await addMember(orm, workspaceId, role, {
    teamIds: ACTOR_TEAMS[role].map((name) => ws.teams[name]),
  });
  const { cookie } = await openSession(orm, workspaceId, actor.id);
  const uid = nextUid();
  const ids: Ids = {
    workspaceId,
    selfId: actor.id,
    uid,
    teamId: ws.teams.eng,
    privateTeamId: ws.teams.ops,
    ownerOnlyTeamId: ws.teams.pub,
    issueId: ws.issues.eng,
    privateIssueId: ws.issues.ops,
    ownerOnlyIssueId: ws.issues.pub,
    peerIssueId: UNUSED,
    privatePeerIssueId: UNUSED,
    ownerOnlyPeerIssueId: UNUSED,
    relationId: UNUSED,
    privateRelationId: UNUSED,
    ownerOnlyRelationId: UNUSED,
    linkId: UNUSED,
    privateLinkId: UNUSED,
    ownerOnlyLinkId: UNUSED,
    ownIssueId: UNUSED,
    ownRelationId: UNUSED,
    ownLinkId: UNUSED,
    labelId: UNUSED,
    privateLabelId: UNUSED,
    ownerOnlyLabelId: UNUSED,
    workspaceLabelId: UNUSED,
    commentId: UNUSED,
    otherCommentId: UNUSED,
    attachmentId: UNUSED,
    privateAttachmentId: UNUSED,
    ownerOnlyAttachmentId: UNUSED,
    fileId: UNUSED,
    privateFileId: UNUSED,
    ownerOnlyFileId: UNUSED,
    otherFileId: UNUSED,
    documentId: UNUSED,
    privateDocumentId: UNUSED,
    ownerOnlyDocumentId: UNUSED,
    stateId: UNUSED,
    privateStateId: UNUSED,
    ownerOnlyStateId: UNUSED,
    sharedViewId: UNUSED,
    privateSharedViewId: UNUSED,
    otherPersonalViewId: UNUSED,
    ownViewId: UNUSED,
    templateId: UNUSED,
    privateTemplateId: UNUSED,
    ownerOnlyTemplateId: UNUSED,
    memberId: UNUSED,
    newcomerId: UNUSED,
    adminId: UNUSED,
    deactivatedId: UNUSED,
    deactivatedAdminId: UNUSED,
    inviteId: UNUSED,
    adminInviteId: UNUSED,
    serviceAccountId: UNUSED,
    serviceTokenId: UNUSED,
    personalTokenId: UNUSED,
    otherPersonalTokenId: UNUSED,
    ownConnectionId: UNUSED,
    otherConnectionId: UNUSED,
    handoffId: UNUSED,
    incomingHandoffId: UNUSED,
    strangerHandoffId: UNUSED,
    unreleasedHandoffId: UNUSED,
    handoffFileId: UNUSED,
    incomingHandoffFileId: UNUSED,
    strangerHandoffFileId: UNUSED,
    stagedFileId: UNUSED,
    pendingStagedFileId: UNUSED,
    otherStagedFileId: UNUSED,
    cycleId: UNUSED,
    privateCycleId: UNUSED,
    completedCycleId: UNUSED,
    projectId: UNUSED,
    privateOnlyProjectId: UNUSED,
    mixedProjectId: UNUSED,
    milestoneId: UNUSED,
    projectUpdateId: UNUSED,
    ownProjectUpdateId: UNUSED,
    initiativeId: UNUSED,
    projectDocumentId: UNUSED,
    triageIssueId: UNUSED,
    privateTriageIssueId: UNUSED,
    ownerOnlyTriageIssueId: UNUSED,
    ...EMBEDDED_FILE_UNUSED(UNUSED),
  };

  const deactivated = async (memberRole: 'member' | 'admin') => {
    const added = await addMember(orm, workspaceId, memberRole);
    await orm.update(member).set({ deactivatedAt: new Date() }).where(eq(member.id, added.id));
    return added.id;
  };
  const pendingInvite = async (inviteRole: Role) => {
    const [row] = await orm
      .insert(invite)
      .values({
        workspaceId,
        email: `target-${uid.toLowerCase()}-${inviteRole}@example.test`,
        role: inviteRole,
        tokenHash: hashToken(generateToken()),
        invitedBy: ws.ownerId,
        expiresAt: new Date(Date.now() + WEEK_MS),
      })
      .returning({ id: invite.id });
    if (!row) throw new Error('invite insert returned no row');
    return row.id;
  };

  // A new issue next to the first one of a team, made by the owner (who belongs to all three teams).
  const owner = await loadClientActor(orm, workspaceId, ws.ownerId, 'web');
  if (!owner) throw new Error('the workspace owner has no actor');
  const peerOf = async (name: TeamName) => {
    const created = await createIssue(orm, owner, { teamId: ws.teams[name], title: `Peer ${uid}` });
    if (!created.ok) throw new Error(`peer issue refused: ${created.error.code}`);
    return created.body.issue.id;
  };
  const JOIN_TARGETS = [
    ['eng', 'peerIssueId', 'relationId', 'linkId'],
    ['ops', 'privatePeerIssueId', 'privateRelationId', 'privateLinkId'],
    ['pub', 'ownerOnlyPeerIssueId', 'ownerOnlyRelationId', 'ownerOnlyLinkId'],
  ] as const;
  for (const [name, peerKey, relationKey, linkKey] of JOIN_TARGETS) {
    const teamId = ws.teams[name];
    if (needs.has(peerKey)) ids[peerKey] = await peerOf(name);
    if (needs.has(relationKey)) {
      const [row] = await orm
        .insert(issueRelation)
        .values({
          workspaceId,
          teamId,
          issueId: ws.issues[name],
          relatedTeamId: teamId,
          relatedIssueId: await peerOf(name),
          type: 'related',
          createdBy: ws.ownerId,
        })
        .returning({ id: issueRelation.id });
      if (!row) throw new Error('relation insert returned no row');
      ids[relationKey] = row.id;
    }
    if (needs.has(linkKey)) {
      const [row] = await orm
        .insert(issueLink)
        .values({
          workspaceId,
          teamId,
          issueId: ws.issues[name],
          url: 'https://example.test/linked',
          createdBy: ws.ownerId,
        })
        .returning({ id: issueLink.id });
      if (!row) throw new Error('link insert returned no row');
      ids[linkKey] = row.id;
    }
  }

  // An issue made by the caller (a guest edits only these), with a relation and a link of their own.
  if (needs.has('ownIssueId') || needs.has('ownRelationId') || needs.has('ownLinkId')) {
    const self = await loadClientActor(orm, workspaceId, actor.id, 'web');
    if (!self) throw new Error('the attempt actor has no actor');
    const made = await createIssue(orm, self, { teamId: ws.teams.eng, title: `Own ${uid}` });
    if (!made.ok) throw new Error(`own issue refused: ${made.error.code}`);
    ids.ownIssueId = made.body.issue.id;
    if (needs.has('ownRelationId')) {
      const [row] = await orm
        .insert(issueRelation)
        .values({
          workspaceId,
          teamId: ws.teams.eng,
          issueId: ids.ownIssueId,
          relatedTeamId: ws.teams.eng,
          relatedIssueId: await peerOf('eng'),
          type: 'related',
          createdBy: actor.id,
        })
        .returning({ id: issueRelation.id });
      if (!row) throw new Error('relation insert returned no row');
      ids.ownRelationId = row.id;
    }
    if (needs.has('ownLinkId')) {
      const [row] = await orm
        .insert(issueLink)
        .values({
          workspaceId,
          teamId: ws.teams.eng,
          issueId: ids.ownIssueId,
          url: 'https://example.test/linked',
          createdBy: actor.id,
        })
        .returning({ id: issueLink.id });
      if (!row) throw new Error('link insert returned no row');
      ids.ownLinkId = row.id;
    }
  }

  const LABEL_TARGETS = [
    ['eng', 'labelId', 'stateId'],
    ['ops', 'privateLabelId', 'privateStateId'],
    ['pub', 'ownerOnlyLabelId', 'ownerOnlyStateId'],
  ] as const;
  const newLabelRow = async (teamId: string | null, name: string) => {
    const [row] = await orm
      .insert(label)
      .values({ workspaceId, teamId, name, color: '#336699' })
      .returning({ id: label.id });
    if (!row) throw new Error('label insert returned no row');
    return row.id;
  };
  for (const [name, labelKey, stateKey] of LABEL_TARGETS) {
    if (needs.has(labelKey)) ids[labelKey] = await newLabelRow(ws.teams[name], `L${uid}`);
    if (needs.has(stateKey)) {
      const [row] = await orm
        .insert(workflowState)
        .values({
          workspaceId,
          teamId: ws.teams[name],
          name: `Review ${uid}`,
          type: 'started',
          position: 50,
        })
        .returning({ id: workflowState.id });
      if (!row) throw new Error('workflow state insert returned no row');
      ids[stateKey] = row.id;
    }
  }
  if (needs.has('workspaceLabelId')) ids.workspaceLabelId = await newLabelRow(null, `WL${uid}`);

  const commentBy = async (authorId: string, body: string) => {
    const [row] = await orm
      .insert(comment)
      .values({
        workspaceId,
        teamId: ws.teams.eng,
        issueId: ws.issues.eng,
        authorId,
        body,
      })
      .returning({ id: comment.id });
    if (!row) throw new Error('comment insert returned no row');
    return row.id;
  };
  if (needs.has('commentId')) ids.commentId = await commentBy(actor.id, `Comment of ${uid}`);
  if (needs.has('otherCommentId')) {
    ids.otherCommentId = await commentBy(ws.ownerId, `Comment of the owner ${uid}`);
  }

  // A file of `uploader` on a new issue of the team (files never pile up on the shared issue), with its object in the
  // storage as a finished upload leaves it.
  const fileFor = async (name: TeamName, uploaderId: string, status: 'pending' | 'ready') => {
    const holder = await peerOf(name);
    const id = crypto.randomUUID();
    const storageKey = `workspaces/${workspaceId}/attachments/${id}`;
    const bytes = new Uint8Array(64);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // A pending upload sits at its staging key (what complete copies from); a ready file at its own key.
    files.put(
      status === 'pending' ? stagingKeyOf(workspaceId, id) : storageKey,
      bytes,
      'image/png',
    );
    await orm.insert(attachment).values({
      id,
      workspaceId,
      teamId: ws.teams[name],
      issueId: holder,
      uploaderId,
      fileName: 'seed.png',
      contentType: 'image/png',
      sizeBytes: 64,
      storageKey,
      status,
      readyAt: status === 'ready' ? new Date() : null,
    });
    return id;
  };
  for (const [name, pendingKey, fileKey] of [
    ['eng', 'attachmentId', 'fileId'],
    ['ops', 'privateAttachmentId', 'privateFileId'],
    ['pub', 'ownerOnlyAttachmentId', 'ownerOnlyFileId'],
  ] as const) {
    if (needs.has(pendingKey)) ids[pendingKey] = await fileFor(name, actor.id, 'pending');
    if (needs.has(fileKey)) ids[fileKey] = await fileFor(name, actor.id, 'ready');
  }
  if (needs.has('otherFileId')) ids.otherFileId = await fileFor('eng', ws.ownerId, 'ready');

  for (const [name, documentKey] of [
    ['eng', 'documentId'],
    ['ops', 'privateDocumentId'],
    ['pub', 'ownerOnlyDocumentId'],
  ] as const) {
    if (!needs.has(documentKey)) continue;
    const [row] = await orm
      .insert(document)
      .values({
        workspaceId,
        teamId: ws.teams[name],
        title: `Doc ${uid}`,
        body: 'Seed text',
        createdBy: ws.ownerId,
        updatedBy: ws.ownerId,
      })
      .returning({ id: document.id });
    if (!row) throw new Error('document insert returned no row');
    ids[documentKey] = row.id;
  }

  const viewOf = async (
    teamName: TeamName,
    ownerId: string,
    shared: boolean,
    label: string,
  ): Promise<string> => {
    const [row] = await orm
      .insert(savedView)
      .values({
        workspaceId,
        teamId: ws.teams[teamName],
        ownerId,
        name: `${label} ${uid}`,
        filters: {},
        display: DEFAULT_DISPLAY,
        shared,
      })
      .returning({ id: savedView.id });
    if (!row) throw new Error('saved view insert returned no row');
    return row.id;
  };
  if (needs.has('sharedViewId')) {
    ids.sharedViewId = await viewOf('eng', ws.ownerId, true, 'Shared view');
  }
  if (needs.has('privateSharedViewId')) {
    ids.privateSharedViewId = await viewOf('ops', ws.ownerId, true, 'Private team view');
  }
  if (needs.has('otherPersonalViewId')) {
    ids.otherPersonalViewId = await viewOf('eng', ws.ownerId, false, 'Personal view');
  }
  if (needs.has('ownViewId')) ids.ownViewId = await viewOf('eng', actor.id, false, 'My view');

  // A template of each team the case uses. The ones of earlier attempts are removed first: a team keeps at most 50, and
  // nothing reads a template after its attempt.
  for (const [name, templateKey] of [
    ['eng', 'templateId'],
    ['ops', 'privateTemplateId'],
    ['pub', 'ownerOnlyTemplateId'],
  ] as const) {
    if (!needs.has(templateKey)) continue;
    await orm.delete(issueTemplate).where(eq(issueTemplate.teamId, ws.teams[name]));
    const [row] = await orm
      .insert(issueTemplate)
      .values({ workspaceId, teamId: ws.teams[name], name: `Template ${uid}`, fields: {} })
      .returning({ id: issueTemplate.id });
    if (!row) throw new Error('template insert returned no row');
    ids[templateKey] = row.id;
  }

  if (needs.has('memberId')) {
    const added = await addMember(orm, workspaceId, 'member', {
      teamIds: [ws.teams.eng, ws.teams.ops, ws.teams.pub],
    });
    ids.memberId = added.id;
  }
  if (needs.has('newcomerId')) ids.newcomerId = (await addMember(orm, workspaceId, 'member')).id;
  if (needs.has('adminId')) ids.adminId = (await addMember(orm, workspaceId, 'admin')).id;
  if (needs.has('deactivatedId')) ids.deactivatedId = await deactivated('member');
  if (needs.has('deactivatedAdminId')) ids.deactivatedAdminId = await deactivated('admin');
  if (needs.has('serviceAccountId') || needs.has('serviceTokenId')) {
    // Made as the workspace owner through the service functions, so the rows are what an admin would have made.
    const owner = await loadActor(orm, workspaceId, ws.ownerId);
    if (!owner) throw new Error('the workspace owner has no actor');
    const created = await createServiceAccount(orm, owner, {
      name: `Importer ${uid}`,
      teamIds: [ws.teams.eng],
    });
    if (!created.ok) throw new Error(`service account setup answered ${created.code}`);
    ids.serviceAccountId = created.value.account.id;
    const minted = await createServiceToken(orm, owner, ids.serviceAccountId, {
      name: `Token ${uid}`,
    });
    if (!minted.ok) throw new Error(`service token setup answered ${minted.code}`);
    ids.serviceTokenId = minted.value.token.id;
  }
  // Personal tokens are written straight to the table (the service caps a person at 20 live ones, and attempts are many).
  const tokenOf = async (memberId: string) => {
    const made = generateSecret('personal');
    const [row] = await orm
      .insert(memberToken)
      .values({
        workspaceId,
        memberId,
        kind: 'personal',
        name: `Token ${uid}`,
        prefix: made.prefix,
        tokenHash: made.hash,
        scopes: ['read'],
        createdBy: memberId,
        expiresAt: new Date(Date.now() + 90 * 86_400_000),
      })
      .returning({ id: memberToken.id });
    if (!row) throw new Error('personal token insert returned no row');
    return row.id;
  };
  if (needs.has('personalTokenId')) ids.personalTokenId = await tokenOf(actor.id);
  if (needs.has('otherPersonalTokenId')) {
    ids.otherPersonalTokenId = await tokenOf((await addMember(orm, workspaceId, 'member')).id);
  }
  // Connections are written straight to the tables too: the flow that makes them is tested on its own.
  const connectionOf = async (memberId: string) => {
    const [row] = await orm
      .insert(mcpGrant)
      .values({
        workspaceId,
        memberId,
        clientId: 'https://client.example.test/metadata.json',
        clientKind: 'cimd',
        clientName: `Client ${uid}`,
        redirectHost: 'client.example.test',
        scopes: ['read'],
        expiresAt: new Date(Date.now() + 365 * 86_400_000),
      })
      .returning({ id: mcpGrant.id });
    if (!row) throw new Error('connection insert returned no row');
    return row.id;
  };
  if (needs.has('ownConnectionId')) ids.ownConnectionId = await connectionOf(actor.id);
  if (needs.has('otherConnectionId')) {
    ids.otherConnectionId = await connectionOf((await addMember(orm, workspaceId, 'member')).id);
  }
  // Handoffs, all through the real send; the released ones are published straight away.
  const handoffs = [
    'handoffId',
    'incomingHandoffId',
    'strangerHandoffId',
    'unreleasedHandoffId',
  ] as const;
  // A handoff file needs the handoff it sits in.
  const wants = new Set(needs);
  for (const [file, parent] of [
    ['handoffFileId', 'handoffId'],
    ['incomingHandoffFileId', 'incomingHandoffId'],
    ['strangerHandoffFileId', 'strangerHandoffId'],
  ] as const) {
    if (needs.has(file)) wants.add(parent);
  }
  if (handoffs.some((key) => wants.has(key))) {
    const toEngMember = async () =>
      (await addMember(orm, workspaceId, 'member', { teamIds: [ws.teams.eng] })).id;
    const make = async (
      senderId: string,
      recipientId: string,
      label: string,
      released: boolean,
    ) => {
      const sender = await loadClientActor(orm, workspaceId, senderId, 'web');
      if (!sender) throw new Error('no sender for the handoff fixture');
      const sent = await sendHandoff(
        orm,
        sender,
        {
          title: `Handoff ${label} ${uid}`,
          body: `${HANDOFF_BODY_MARK} ${label} ${uid}`,
          recipientIds: [recipientId],
        },
        {
          idempotencyKey: `fixture-${uid}-${label}`,
          // The released ones were sent long ago; the unreleased one is still inside its undo window.
          now: () => new Date(Date.now() - (released ? 120_000 : 0)),
        },
      );
      if (!sent.ok) throw new Error(`handoff setup answered ${sent.code}`);
      if (released) {
        await orm
          .update(handoff)
          .set({ releasedAt: new Date() })
          .where(eq(handoff.id, sent.value.id));
      }
      return sent.value.id;
    };
    if (wants.has('handoffId')) {
      // Sent by the caller to the workspace owner (to the admin of the workspace when the caller is the owner).
      const target = role === 'owner' ? await toEngMember() : ws.ownerId;
      ids.handoffId = await make(actor.id, target, 'sent', true);
    }
    if (wants.has('incomingHandoffId')) {
      ids.incomingHandoffId = await make(
        ws.ownerId === actor.id ? await toEngMember() : ws.ownerId,
        actor.id,
        'incoming',
        true,
      );
    }
    if (wants.has('strangerHandoffId')) {
      ids.strangerHandoffId = await make(
        await toEngMember(),
        await toEngMember(),
        'stranger',
        true,
      );
    }
    if (wants.has('unreleasedHandoffId')) {
      const target = role === 'owner' ? await toEngMember() : ws.ownerId;
      ids.unreleasedHandoffId = await make(actor.id, target, 'unreleased', false);
    }
  }
  await handoffFileRows(
    { orm, files, workspaceId, teamId: ws.teams.eng, actorId: actor.id, needs },
    ids,
  );
  await planningRows(orm, ws, actor.id, uid, needs, ids);
  await embeddedFileRows({ orm, ws, uid, needs }, ids);
  if (needs.has('inviteId')) ids.inviteId = await pendingInvite('member');
  if (needs.has('adminInviteId')) ids.adminInviteId = await pendingInvite('admin');
  return { cookie, ids };
}

const CYCLE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * The planning rows an attempt uses, made with plain inserts (no planning service exists to call): cycles of the public and
 * the private team, projects of one team, of the private team only and of both a public and the private team, a milestone,
 * two project updates, an initiative and a project document. Cycle numbers and starts are unique per attempt.
 */
async function planningRows(
  orm: Orm,
  ws: Workspace,
  actorId: string,
  uid: string,
  needs: ReadonlySet<keyof Ids>,
  ids: Ids,
): Promise<void> {
  const { workspaceId, ownerId } = ws;
  const n = attemptCounter;

  const makeCycle = async (teamId: string, number: number, startsAt: Date, completed: boolean) => {
    const [row] = await orm
      .insert(cycle)
      .values({
        workspaceId,
        teamId,
        number,
        startsAt,
        endsAt: new Date(startsAt.getTime() + CYCLE_MS),
        timezone: 'UTC',
        startedAt: startsAt,
        completedAt: completed ? new Date(startsAt.getTime() + CYCLE_MS) : null,
      })
      .returning({ id: cycle.id });
    if (!row) throw new Error('cycle insert returned no row');
    return row.id;
  };
  const upcoming = new Date(Date.UTC(2027, 0, 4) + n * CYCLE_MS);
  if (needs.has('cycleId')) ids.cycleId = await makeCycle(ws.teams.eng, n, upcoming, false);
  if (needs.has('privateCycleId')) {
    ids.privateCycleId = await makeCycle(ws.teams.ops, n, upcoming, false);
  }
  if (needs.has('completedCycleId')) {
    const past = new Date(Date.UTC(2025, 0, 6) + n * CYCLE_MS);
    ids.completedCycleId = await makeCycle(ws.teams.eng, 1_000_000 + n, past, true);
  }

  const makeProject = async (name: string, teamIds: string[]) => {
    const [row] = await orm
      .insert(project)
      .values({ workspaceId, name: `${name} ${uid}`, createdBy: ownerId })
      .returning({ id: project.id });
    if (!row) throw new Error('project insert returned no row');
    await orm
      .insert(projectTeam)
      .values(teamIds.map((teamId) => ({ workspaceId, projectId: row.id, teamId })));
    return row.id;
  };
  const needsProject =
    needs.has('projectId') ||
    needs.has('milestoneId') ||
    needs.has('projectUpdateId') ||
    needs.has('ownProjectUpdateId') ||
    needs.has('projectDocumentId');
  if (needsProject) ids.projectId = await makeProject('Project', [ws.teams.eng]);
  if (needs.has('privateOnlyProjectId')) {
    ids.privateOnlyProjectId = await makeProject('Private project', [ws.teams.ops]);
  }
  if (needs.has('mixedProjectId')) {
    ids.mixedProjectId = await makeProject('Mixed project', [ws.teams.pub, ws.teams.ops]);
  }

  if (needs.has('milestoneId')) {
    const [row] = await orm
      .insert(projectMilestone)
      .values({ workspaceId, projectId: ids.projectId, name: `Milestone ${uid}` })
      .returning({ id: projectMilestone.id });
    if (!row) throw new Error('milestone insert returned no row');
    ids.milestoneId = row.id;
  }
  const makeUpdate = async (authorId: string) => {
    const [row] = await orm
      .insert(projectUpdate)
      .values({
        workspaceId,
        projectId: ids.projectId,
        authorId,
        health: 'on_track',
        body: `Update ${uid}`,
      })
      .returning({ id: projectUpdate.id });
    if (!row) throw new Error('project update insert returned no row');
    return row.id;
  };
  if (needs.has('projectUpdateId')) ids.projectUpdateId = await makeUpdate(ownerId);
  if (needs.has('ownProjectUpdateId')) ids.ownProjectUpdateId = await makeUpdate(actorId);

  if (needs.has('initiativeId')) {
    const [row] = await orm
      .insert(initiative)
      .values({ workspaceId, name: `Initiative ${uid}`, ownerId })
      .returning({ id: initiative.id });
    if (!row) throw new Error('initiative insert returned no row');
    ids.initiativeId = row.id;
  }
  if (needs.has('projectDocumentId')) {
    const [row] = await orm
      .insert(document)
      .values({
        workspaceId,
        teamId: ws.teams.eng,
        projectId: ids.projectId,
        title: `Project document ${uid}`,
        createdBy: ownerId,
        updatedBy: ownerId,
      })
      .returning({ id: document.id });
    if (!row) throw new Error('document insert returned no row');
    ids.projectDocumentId = row.id;
  }

  // One issue per team in its triage state, made by the owner (who belongs to all three teams).
  const owner = await loadClientActor(orm, workspaceId, ownerId, 'web');
  if (!owner) throw new Error('the workspace owner has no actor');
  for (const [name, key] of [
    ['eng', 'triageIssueId'],
    ['ops', 'privateTriageIssueId'],
    ['pub', 'ownerOnlyTriageIssueId'],
  ] as const) {
    if (!needs.has(key)) continue;
    const [triage] = await orm
      .select({ id: workflowState.id })
      .from(workflowState)
      .where(and(eq(workflowState.teamId, ws.teams[name]), eq(workflowState.type, 'triage')));
    if (!triage) throw new Error('the team has no triage state');
    const made = await createIssue(orm, owner, {
      teamId: ws.teams[name],
      title: `Triage ${uid}`,
      stateId: triage.id,
    });
    if (!made.ok) throw new Error(`triage issue refused: ${made.error.code}`);
    ids[key] = made.body.issue.id;
  }
}

/** What a call answered: the status and, for a refusal, the `error` code of the body. */
export type Outcome = { status: number; error?: string };

export type World = {
  /** Two workspaces with the same layout. */
  a: Workspace;
  b: Workspace;
  app: App;
  /** A fresh actor of `role` in `ws` and the targets `c` needs (none without a case: a session only). */
  attempt(ws: Workspace, role: Role, c?: EndpointCase): Promise<Attempt>;
  /**
   * Calls `c` with `ids`, signed in with `cookie` when given. Writes carry the Origin the CSRF guard expects. `headers`
   * are sent as they are (the bearer fence sends an `Authorization` header to every case).
   */
  send(
    c: EndpointCase,
    ids: Ids,
    cookie?: string,
    headers?: Record<string, string>,
  ): Promise<Outcome>;
  /** The same call, answering the status, the headers and the whole body text. */
  sendRaw(
    c: EndpointCase,
    ids: Ids,
    cookie?: string,
    headers?: Record<string, string>,
  ): Promise<{ status: number; headers: Headers; text: string }>;
};

/**
 * The real app (session cookies, memory mailer, the shape proxy with an Electric that answers 200 to everything) over
 * `db`, and two workspaces. Call once per test file; attempts create their own rows.
 */
export async function createWorld(db: Db): Promise<World> {
  // The files of the world live in memory: the same contract as the S3 storage, no network.
  const files = createFakeStorage();
  // The import is on in the world, over a stand-in of the other tool: no request leaves this machine.
  const importSecrets = testSecrets();
  const importWorld = await startImportWorld(importSecrets);
  const app = createApp({
    brand: testBrand,
    db,
    config: { appUrl: ORIGIN, trustProxy: false },
    mailer: createMemoryMailer(),
    auth: createSessionActorResolver({ orm: db.orm, appUrl: ORIGIN }),
    electric: { url: 'http://electric.test:3000', secret: 'test-secret' },
    files,
    secrets: importSecrets,
    importHttp: importWorld.http,
    fetchUpstream: async () =>
      new Response('[{"headers":{"control":"up-to-date"}}]', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  const a = await createWorkspace(db.orm);
  const b = await createWorkspace(db.orm);

  const sendRaw: World['sendRaw'] = async (c, ids, cookie, extra) => {
    const body = bodyOf(c, ids);
    const headers: Record<string, string> = { origin: ORIGIN, ...c.headers?.(ids), ...extra };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await app.fetch(
      new Request(`${ORIGIN}${c.path(ids)}${queryOf(c, ids)}`, {
        method: c.method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, headers: res.headers, text: await res.text() };
  };

  return {
    a,
    b,
    app,
    attempt: (ws, role, c) => newAttempt(db.orm, ws, role, c ? idsUsedBy(c) : new Set(), files),
    sendRaw,
    async send(c, ids, cookie, extra) {
      const { status, text } = await sendRaw(c, ids, cookie, extra);
      const res = { status };
      let error: string | undefined;
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === 'string') error = parsed.error;
      } catch {
        // A success body, or one that is not JSON: no error code to report.
      }
      return { status: res.status, error };
    },
  };
}

/**
 * An app with every route mounted and nothing behind it, to read its routes without a database: handlers are never
 * reached. Same dependencies as `createWorld`, stubbed.
 */
export function createRouteProbeApp(): App {
  const never = async () => {
    throw new Error('the route probe app answers no request');
  };
  return createApp({
    brand: testBrand,
    db: { health: never, orm: {} as Orm },
    config: { appUrl: ORIGIN, trustProxy: false },
    mailer: createMemoryMailer(),
    auth: { resolveActor: never },
    electric: { url: 'http://electric.test:3000', secret: 'test-secret' },
  });
}
