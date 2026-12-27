// The admin calls the settings screens make: one function per server route, typed with what it answers.
// Writes answer `{ txid }` when the change reaches a synced table; the caller waits for it (`awaitSynced`).
import type { WorkflowStateType } from '@torch/shared/db/schema';
import type { MentionCandidateDto } from '@torch/shared/mentions';
import type { InviteCreateInput, ProfileUpdateInput } from '@torch/shared/mutations/admin';
import type {
  LabelCreateInput,
  LabelUpdateInput,
  WorkflowStateCreateInput,
  WorkflowStateUpdateInput,
} from '@torch/shared/mutations/workflow';
import type { Role } from '@torch/shared/permissions';
import type { TeamSettings, TeamSettingsInput } from '@torch/shared/planning/team-settings';
import type { TemplateDto, TemplateInput, TemplateUpdateInput } from '@torch/shared/templates';
import type { SavedViewDto, SavedViewInput, SavedViewUpdateInput } from '@torch/shared/views';
import { apiFetch } from '../api.ts';

/** A row of `GET /members` (owners and admins only): the synced profile plus the email. */
export type AdminMember = {
  id: string;
  name: string;
  handle: string;
  role: Role;
  email: string;
  locale: 'en' | 'it';
  deactivatedAt: string | null;
  createdAt: string;
  /** Brought in from another tool and not signed in yet. */
  imported: boolean;
};

export type AdminInvite = {
  id: string;
  email: string;
  role: Role;
  teamIds: string[];
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
};

/** A private team in the management directory: name and size, never its people or issues. */
export type DirectoryTeam = {
  id: string;
  key: string;
  name: string;
  memberCount: number;
  isMember: boolean;
};

export type InvitePreview = {
  workspaceName: string;
  email: string;
  role: Role;
  teams: { key: string; name: string }[];
};

/** A workflow state as the server answers a write on it. */
export type WorkflowStateDto = {
  id: string;
  teamId: string;
  name: string;
  type: WorkflowStateType;
  position: number;
  color: string;
  archivedAt: string | null;
  createdAt: string;
};

/** A label as the server answers a write on it (`teamId` null: a workspace label). */
export type LabelDto = {
  id: string;
  teamId: string | null;
  parentId: string | null;
  name: string;
  color: string;
  isGroup: boolean;
  archivedAt: string | null;
  createdAt: string;
};

const base = (workspaceId: string) => `/api/w/${workspaceId}`;
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export const adminApi = {
  members: (ws: string) => apiFetch<{ members: AdminMember[] }>(`${base(ws)}/members`),
  changeRole: (ws: string, memberId: string, role: Role) =>
    apiFetch<{ txid: number }>(`${base(ws)}/members/${memberId}`, send('PATCH', { role })),
  setActive: (ws: string, memberId: string, active: boolean) =>
    apiFetch<{ txid: number }>(
      `${base(ws)}/members/${memberId}/${active ? 'reactivate' : 'deactivate'}`,
      send('POST'),
    ),
  updateProfile: (ws: string, patch: ProfileUpdateInput) =>
    apiFetch<{ txid: number }>(`${base(ws)}/me`, send('PATCH', patch)),

  invites: (ws: string) => apiFetch<{ invites: AdminInvite[] }>(`${base(ws)}/invites`),
  createInvite: (ws: string, input: InviteCreateInput) =>
    apiFetch<{ inviteId: string }>(`${base(ws)}/invites`, send('POST', input)),
  resendInvite: (ws: string, inviteId: string) =>
    apiFetch<{ status: 'sent' }>(`${base(ws)}/invites/${inviteId}/resend`, send('POST')),
  revokeInvite: (ws: string, inviteId: string) =>
    apiFetch<{ txid: number }>(`${base(ws)}/invites/${inviteId}`, send('DELETE')),

  createTeam: (ws: string, input: { key: string; name: string; private?: boolean }) =>
    apiFetch<{ teamId: string; txid: number }>(`${base(ws)}/teams`, send('POST', input)),
  updateTeam: (ws: string, teamId: string, patch: { name?: string; private?: boolean }) =>
    apiFetch<{ txid: number }>(`${base(ws)}/teams/${teamId}`, send('PATCH', patch)),
  addTeamMember: (ws: string, teamId: string, memberId: string) =>
    apiFetch<{ txid: number }>(`${base(ws)}/teams/${teamId}/members`, send('POST', { memberId })),
  removeTeamMember: (ws: string, teamId: string, memberId: string) =>
    apiFetch<{ txid: number }>(`${base(ws)}/teams/${teamId}/members/${memberId}`, send('DELETE')),
  privateTeams: (ws: string) => apiFetch<{ teams: DirectoryTeam[] }>(`${base(ws)}/admin/teams`),

  // The planning settings of a team (cycles, triage, estimate scale): read and written over REST; the write answers the
  // txid of the `teams` row it changed, which the sidebar follows through the synced teams shape.
  getTeamSettings: (ws: string, teamId: string) =>
    apiFetch<{ settings: TeamSettings }>(`${base(ws)}/teams/${teamId}/settings`),
  updateTeamSettings: (ws: string, teamId: string, patch: TeamSettingsInput) =>
    apiFetch<{ txid: number }>(`${base(ws)}/teams/${teamId}/settings`, send('PATCH', patch)),

  // Workflow states and labels: online writes; the screens read the snapshots and ask for them again after each write.
  createState: (ws: string, teamId: string, input: WorkflowStateCreateInput) =>
    apiFetch<{ state: WorkflowStateDto; txid: number }>(
      `${base(ws)}/teams/${teamId}/workflow-states`,
      send('POST', input),
    ),
  updateState: (ws: string, teamId: string, stateId: string, patch: WorkflowStateUpdateInput) =>
    apiFetch<{ state: WorkflowStateDto; txid: number }>(
      `${base(ws)}/teams/${teamId}/workflow-states/${stateId}`,
      send('PATCH', patch),
    ),
  archiveState: (ws: string, teamId: string, stateId: string, moveIssuesTo?: string) =>
    apiFetch<{ state: WorkflowStateDto; txid: number }>(
      `${base(ws)}/teams/${teamId}/workflow-states/${stateId}/archive`,
      send('POST', moveIssuesTo ? { moveIssuesTo } : undefined),
    ),
  createLabel: (ws: string, input: LabelCreateInput) =>
    apiFetch<{ label: LabelDto; txid: number }>(`${base(ws)}/labels`, send('POST', input)),
  updateLabel: (ws: string, labelId: string, patch: LabelUpdateInput) =>
    apiFetch<{ label: LabelDto; txid: number }>(
      `${base(ws)}/labels/${labelId}`,
      send('PATCH', patch),
    ),
  archiveLabel: (ws: string, labelId: string) =>
    apiFetch<{ label: LabelDto; txid: number }>(
      `${base(ws)}/labels/${labelId}/archive`,
      send('POST'),
    ),

  // Saved views of the issue screens: read over REST (not synced), online writes.
  views: (ws: string, teamId: string) =>
    apiFetch<{ views: SavedViewDto[] }>(`${base(ws)}/views?teamId=${encodeURIComponent(teamId)}`),
  createView: (ws: string, input: SavedViewInput) =>
    apiFetch<{ view: SavedViewDto }>(`${base(ws)}/views`, send('POST', input)),
  updateView: (ws: string, viewId: string, patch: SavedViewUpdateInput) =>
    apiFetch<{ view: SavedViewDto }>(`${base(ws)}/views/${viewId}`, send('PATCH', patch)),
  deleteView: (ws: string, viewId: string) =>
    apiFetch<{ id: string }>(`${base(ws)}/views/${viewId}`, send('DELETE')),

  // Issue templates of a team: read over REST (not synced), online writes.
  templates: (ws: string, teamId: string) =>
    apiFetch<{ templates: TemplateDto[] }>(
      `${base(ws)}/templates?teamId=${encodeURIComponent(teamId)}`,
    ),
  createTemplate: (ws: string, input: TemplateInput) =>
    apiFetch<{ template: TemplateDto }>(`${base(ws)}/templates`, send('POST', input)),
  updateTemplate: (ws: string, templateId: string, patch: TemplateUpdateInput) =>
    apiFetch<{ template: TemplateDto }>(
      `${base(ws)}/templates/${templateId}`,
      send('PATCH', patch),
    ),
  deleteTemplate: (ws: string, templateId: string) =>
    apiFetch<{ id: string }>(`${base(ws)}/templates/${templateId}`, send('DELETE')),

  // The people the `@` menu of a team offers: read over REST, never from the synced member list.
  mentionCandidates: (ws: string, teamId: string) =>
    apiFetch<{ members: MentionCandidateDto[] }>(
      `${base(ws)}/teams/${encodeURIComponent(teamId)}/mention-candidates`,
    ),

  // The two calls of the invitation page: the link holder is not signed in, so no workspace in the path.
  previewInvite: (token: string) =>
    apiFetch<InvitePreview>('/api/invites/preview', send('POST', { token })),
  acceptInvite: (token: string, name: string) =>
    apiFetch<{ workspaces: unknown[] }>('/api/invites/accept', send('POST', { token, name })),
};
