// Core tables (spec §6). Every table carries `workspace_id`; foreign keys between workspace-scoped
// tables are composite `(workspace_id, x_id)` (and `(team_id, state_id)` for workflow states), so a row
// can never point at another workspace's or another team's data, whatever the application code does.
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { McpScope } from '../mcp-scopes.ts';
import {
  ACTIVITY_CLIENTS,
  EMAIL_STATUSES,
  EMBEDDED_FILE_OWNER_TYPES,
  EMBEDDED_FILE_STATUSES,
  ESTIMATE_SCALES,
  HANDOFF_STATUSES,
  IMPORT_KINDS,
  IMPORT_NOTE_SEVERITIES,
  IMPORT_PHASES,
  IMPORT_RUN_KINDS,
  IMPORT_RUN_STATUSES,
  IMPORT_SOURCES,
  ISSUE_RELATION_TYPES,
  MEMBER_KINDS,
  MEMBER_LOCALES,
  MEMBER_ROLES,
  PROJECT_HEALTHS,
  PROJECT_STATUSES,
  STAGED_KINDS,
  WORKFLOW_STATE_TYPES,
} from './enums.ts';

export {
  ACTIVITY_CLIENTS,
  type ActivityClient,
  EMAIL_STATUSES,
  EMBEDDED_FILE_OWNER_TYPES,
  EMBEDDED_FILE_STATUSES,
  type EmailStatus,
  type EmbeddedFileOwnerType,
  type EmbeddedFileStatus,
  ESTIMATE_SCALES,
  type EstimateScale,
  HANDOFF_STATUSES,
  type HandoffStatus,
  IMPORT_KINDS,
  IMPORT_NOTE_SEVERITIES,
  IMPORT_PHASES,
  IMPORT_RUN_KINDS,
  IMPORT_RUN_STATUSES,
  IMPORT_SOURCES,
  type ImportKind,
  type ImportNoteSeverity,
  type ImportPhase,
  type ImportRunKind,
  type ImportRunStatus,
  type ImportSource,
  ISSUE_RELATION_TYPES,
  type IssueRelationType,
  MEMBER_KINDS,
  MEMBER_LOCALES,
  MEMBER_ROLES,
  type MemberKind,
  type MemberLocale,
  type MemberRole,
  PROJECT_HEALTHS,
  PROJECT_STATUSES,
  type ProjectHealth,
  type ProjectStatus,
  STAGED_KINDS,
  type StagedKind,
  WORKFLOW_STATE_TYPES,
  type WorkflowStateType,
} from './enums.ts';

/** What the audit log records (admin actions). Entries carry ids, roles and counts, never emails or free text. */
export const AUDIT_ACTIONS = [
  'member.role_changed',
  'member.deactivated',
  'member.reactivated',
  'member.profile_updated',
  'invite.created',
  'invite.resent',
  'invite.revoked',
  'invite.accepted',
  'team.created',
  'team.updated',
  'team.member_added',
  'team.member_removed',
  'team.admin_joined',
  'team.emptied',
  'team.settings_changed',
  'cycle.completed_early',
  'service_account.created',
  'service_account.teams_changed',
  'service_account.deactivated',
  'service_token.created',
  'service_token.revoked',
  'personal_token.created',
  'personal_token.revoked',
  'mcp_grant.created',
  'mcp_grant.revoked',
  'mcp_grant.refresh_reuse_detected',
  'import.connected',
  'import.disconnected',
  'import.dry_run_started',
  'import.started',
  'import.completed',
  'import.canceled',
  'import.finished',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const AUDIT_TARGET_TYPES = [
  'member',
  'invite',
  'team',
  'team_member',
  'cycle',
  'service_account',
  'service_token',
  'member_token',
  'mcp_grant',
  'import_connection',
  'import_run',
] as const;
export type AuditTargetType = (typeof AUDIT_TARGET_TYPES)[number];

export const memberRole = pgEnum('member_role', MEMBER_ROLES);
export const memberKind = pgEnum('member_kind', MEMBER_KINDS);
export const locale = pgEnum('locale', MEMBER_LOCALES);
export const workflowStateType = pgEnum('workflow_state_type', WORKFLOW_STATE_TYPES);
export const issueRelationType = pgEnum('issue_relation_type', ISSUE_RELATION_TYPES);
export const activityClient = pgEnum('activity_client', ACTIVITY_CLIENTS);
export const projectStatus = pgEnum('project_status', PROJECT_STATUSES);
export const projectHealth = pgEnum('project_health', PROJECT_HEALTHS);

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const workspace = pgTable(
  'workspace',
  {
    id: id(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique('workspace_slug_unique').on(t.slug)],
);

export const member = pgTable(
  'member',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    email: text('email').notNull(),
    name: text('name').notNull(),
    handle: text('handle').notNull(),
    role: memberRole('role').notNull(),
    /** `service` rows are integrator accounts: bearer tokens only, never a sign-in, never a person to pick. */
    kind: memberKind('kind').notNull().default('person'),
    locale: locale('locale').notNull().default('en'),
    timezone: text('timezone').notNull().default('UTC'),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
    /** The first sign-in of this person. Kept here, not derived: sessions and sign-in links are cleaned up. */
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('member_workspace_email_unique').on(t.workspaceId, t.email),
    unique('member_workspace_handle_unique').on(t.workspaceId, t.handle),
    // Target of the composite foreign keys of every table that points at a member.
    unique('member_workspace_id_unique').on(t.workspaceId, t.id),
    check('member_email_normalised', sql`${t.email} = lower(btrim(${t.email}))`),
    // A service account can only ever be the most restricted role, and its address is reserved (RFC 2606: it never
    // receives mail), so no sign-in link can reach it and no role change can widen it by accident.
    check('member_service_is_guest', sql`${t.kind} = 'person' or ${t.role} = 'guest'`),
    check('member_service_email', sql`${t.kind} = 'person' or ${t.email} like '%@service.invalid'`),
  ],
);

export const team = pgTable(
  'team',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    key: text('key').notNull(),
    name: text('name').notNull(),
    private: boolean('private').notNull().default(false),
    issueCounter: integer('issue_counter').notNull().default(0),
    // Planning settings. The zone is an IANA name (checked by the service); cycles are off until a team turns them on.
    timezone: text('timezone').notNull().default('UTC'),
    cyclesEnabled: boolean('cycles_enabled').notNull().default(false),
    cycleWeeks: smallint('cycle_weeks').notNull().default(2),
    cycleStartWeekday: smallint('cycle_start_weekday').notNull().default(1),
    cycleStartMinute: smallint('cycle_start_minute').notNull().default(0),
    cycleUpcoming: smallint('cycle_upcoming').notNull().default(2),
    triageEnabled: boolean('triage_enabled').notNull().default(false),
    estimateScale: text('estimate_scale')
      .$type<(typeof ESTIMATE_SCALES)[number]>()
      .notNull()
      .default('fibonacci'),
    /**
     * Set from the first import until an admin finishes the move: the team is still being moved from another tool.
     * While it is set, whatever gives an issue a number in this team (creating one today, moving one between teams
     * if that is ever built) must respect the hold, so an identifier can never clash with the ones the import brings;
     * the cycle tick skips the team too. Edits, comments and files stay allowed.
     */
    movingFrom: text('moving_from').$type<(typeof IMPORT_SOURCES)[number]>(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('team_workspace_key_unique').on(t.workspaceId, t.key),
    unique('team_workspace_id_unique').on(t.workspaceId, t.id),
    check('team_key_format', sql`${t.key} ~ '^[A-Z][A-Z0-9]{0,6}$'`),
    check('team_cycle_weeks_range', sql`${t.cycleWeeks} between 1 and 8`),
    check('team_cycle_start_weekday_range', sql`${t.cycleStartWeekday} between 1 and 7`),
    check('team_cycle_start_minute_range', sql`${t.cycleStartMinute} between 0 and 1439`),
    check('team_cycle_upcoming_range', sql`${t.cycleUpcoming} between 1 and 6`),
    check(
      'team_moving_from_known',
      sql`${t.movingFrom} is null or ${t.movingFrom} in (${sql.raw(IMPORT_SOURCES.map((v) => `'${v}'`).join(', '))})`,
    ),
    check(
      'team_estimate_scale_known',
      sql`${t.estimateScale} in (${sql.raw(ESTIMATE_SCALES.map((v) => `'${v}'`).join(', '))})`,
    ),
  ],
);

export const teamMember = pgTable(
  'team_member',
  {
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    memberId: uuid('member_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.memberId] }),
    foreignKey({
      name: 'team_member_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'team_member_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
  ],
);

export const workflowState = pgTable(
  'workflow_state',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    name: text('name').notNull(),
    type: workflowStateType('type').notNull(),
    position: integer('position').notNull(),
    color: text('color').notNull().default('#94a3b8'),
    // An archived state keeps its issues' history and stays readable; it takes no new issues and frees its name.
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // A name is unique per team among states that are not archived (the same rule as labels).
    uniqueIndex('workflow_state_team_name_unique')
      .on(t.teamId, sql`lower(${t.name})`)
      .where(sql`${t.archivedAt} is null`),
    // Target of the issue's composite foreign key: a state belongs to exactly one team.
    unique('workflow_state_team_id_unique').on(t.teamId, t.id),
    foreignKey({
      name: 'workflow_state_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Priority follows Linear: 0 none, 1 urgent, 2 high, 3 medium, 4 low. `sort_order` is Linear's float (a new issue
 * goes to the top of its state); `parent_id` makes sub-issues of any depth (a cycle is refused by the mutation, under a
 * lock); `started_at`, `completed_at` and `canceled_at` follow the state the issue is in.
 */
export const issue = pgTable(
  'issue',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    stateId: uuid('state_id').notNull(),
    priority: smallint('priority').notNull().default(0),
    estimate: smallint('estimate'),
    dueDate: date('due_date', { mode: 'string' }),
    assigneeId: uuid('assignee_id'),
    creatorId: uuid('creator_id').notNull(),
    parentId: uuid('parent_id'),
    sortOrder: doublePrecision('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    cycleId: uuid('cycle_id'),
    projectId: uuid('project_id'),
    projectMilestoneId: uuid('project_milestone_id'),
  },
  (t) => [
    unique('issue_team_number_unique').on(t.teamId, t.number),
    // Targets of the composite foreign keys: the parent (workspace, id) and the join tables (workspace, team, id).
    unique('issue_workspace_id_unique').on(t.workspaceId, t.id),
    unique('issue_workspace_team_id_unique').on(t.workspaceId, t.teamId, t.id),
    index('issue_team_id_idx').on(t.teamId),
    // The updated-after poll and the cursor order walk this index.
    index('issue_workspace_updated_idx').on(t.workspaceId, t.updatedAt, t.id),
    index('issue_parent_idx').on(t.parentId),
    check('issue_priority_range', sql`${t.priority} between 0 and 4`),
    check('issue_estimate_range', sql`${t.estimate} between 0 and 64`),
    check('issue_parent_not_self', sql`${t.parentId} <> ${t.id}`),
    check(
      'issue_milestone_needs_project',
      sql`${t.projectMilestoneId} is null or ${t.projectId} is not null`,
    ),
    index('issue_cycle_idx').on(t.cycleId).where(sql`${t.cycleId} is not null`),
    index('issue_project_idx').on(t.projectId).where(sql`${t.projectId} is not null`),
    // A cycle belongs to one team: the key is (team, cycle), so an issue cannot sit in another team's cycle.
    foreignKey({
      name: 'issue_cycle_fk',
      columns: [t.teamId, t.cycleId],
      foreignColumns: [cycle.teamId, cycle.id],
    }),
    foreignKey({
      name: 'issue_project_fk',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }),
    // Deleting a milestone clears only the milestone column; the migration spells the column list
    // (ON DELETE SET NULL (project_milestone_id)), which this builder cannot express, so the issue keeps its project.
    foreignKey({
      name: 'issue_milestone_fk',
      columns: [t.projectId, t.projectMilestoneId],
      foreignColumns: [projectMilestone.projectId, projectMilestone.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'issue_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
    foreignKey({
      name: 'issue_state_fk',
      columns: [t.teamId, t.stateId],
      foreignColumns: [workflowState.teamId, workflowState.id],
    }),
    foreignKey({
      name: 'issue_assignee_fk',
      columns: [t.workspaceId, t.assigneeId],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'issue_creator_fk',
      columns: [t.workspaceId, t.creatorId],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'issue_parent_fk',
      columns: [t.workspaceId, t.parentId],
      foreignColumns: [t.workspaceId, t.id],
    }),
  ],
);

/** A label of the workspace (`team_id` null) or of one team. A group is a label with `is_group`; its children point at it. */
export const label = pgTable(
  'label',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id'),
    parentId: uuid('parent_id'),
    name: text('name').notNull(),
    color: text('color').notNull(),
    isGroup: boolean('is_group').notNull().default(false),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // Target of the composite foreign keys that point at a label.
    unique('label_workspace_id_unique').on(t.workspaceId, t.id),
    // A name is unique per scope (the workspace, or one team) among labels that are not archived.
    uniqueIndex('label_scope_name_unique')
      .on(
        t.workspaceId,
        sql`coalesce(${t.teamId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        sql`lower(${t.name})`,
      )
      .where(sql`${t.archivedAt} is null`),
    index('label_team_idx').on(t.teamId),
    check('label_parent_not_self', sql`${t.parentId} <> ${t.id}`),
    foreignKey({
      name: 'label_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
    foreignKey({
      name: 'label_parent_fk',
      columns: [t.workspaceId, t.parentId],
      foreignColumns: [t.workspaceId, t.id],
    }),
  ],
);

/** A label on an issue. `team_id` repeats the issue's team (the composite key pins it) so a shape can filter by it. */
export const issueLabel = pgTable(
  'issue_label',
  {
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    labelId: uuid('label_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.issueId, t.labelId] }),
    index('issue_label_team_idx').on(t.teamId),
    index('issue_label_label_idx').on(t.labelId),
    foreignKey({
      name: 'issue_label_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'issue_label_label_fk',
      columns: [t.workspaceId, t.labelId],
      foreignColumns: [label.workspaceId, label.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A relation between two issues, stored once with a direction (`blocks`: issue blocks related issue; `duplicate`: issue
 * duplicates related issue). `related` is symmetric and is stored with the lower id first. Both ends carry their team,
 * so a team's shape can include relations that point into it; the other end may be in another team.
 */
export const issueRelation = pgTable(
  'issue_relation',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    relatedTeamId: uuid('related_team_id').notNull(),
    relatedIssueId: uuid('related_issue_id').notNull(),
    type: issueRelationType('type').notNull(),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('issue_relation_unique').on(t.issueId, t.relatedIssueId, t.type),
    // `related` and `duplicate` hold between two issues whichever end they were added from: one row per pair and type.
    uniqueIndex('issue_relation_pair_unique')
      .on(
        sql`least(${t.issueId}, ${t.relatedIssueId})`,
        sql`greatest(${t.issueId}, ${t.relatedIssueId})`,
        t.type,
      )
      .where(sql`${t.type} in ('related', 'duplicate')`),
    index('issue_relation_team_idx').on(t.teamId),
    index('issue_relation_related_idx').on(t.relatedTeamId, t.relatedIssueId),
    // The relations that point at an issue (the issue's own are served by the unique key, which starts with the id).
    index('issue_relation_related_issue_idx').on(t.relatedIssueId),
    check('issue_relation_not_self', sql`${t.issueId} <> ${t.relatedIssueId}`),
    foreignKey({
      name: 'issue_relation_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'issue_relation_related_fk',
      columns: [t.workspaceId, t.relatedTeamId, t.relatedIssueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'issue_relation_created_by_fk',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

export const issueSubscriber = pgTable(
  'issue_subscriber',
  {
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    memberId: uuid('member_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.issueId, t.memberId] }),
    index('issue_subscriber_team_idx').on(t.teamId),
    foreignKey({
      name: 'issue_subscriber_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'issue_subscriber_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
  ],
);

/** An external link on an issue. Only http and https are stored; the page that renders it never sees another scheme. */
export const issueLink = pgTable(
  'issue_link',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    url: text('url').notNull(),
    title: text('title'),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('issue_link_team_idx').on(t.teamId),
    index('issue_link_issue_idx').on(t.issueId),
    check('issue_link_url_scheme', sql`${t.url} ~ '^https?://'`),
    foreignKey({
      name: 'issue_link_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'issue_link_created_by_fk',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

export const loginToken = pgTable(
  'login_token',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (t) => [
    index('login_token_token_hash_idx').on(t.tokenHash),
    foreignKey({
      name: 'login_token_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
  ],
);

export const session = pgTable(
  'session',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdAt: createdAt(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    userAgent: text('user_agent'),
  },
  (t) => [
    index('session_token_hash_workspace_idx').on(t.tokenHash, t.workspaceId),
    foreignKey({
      name: 'session_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A bearer token of a service account (`member.kind = 'service'`). Only the SHA-256 of the secret is stored; `prefix`
 * (the first 11 characters of the secret) is shown to admins so a token can be told apart. One account holds several
 * tokens (rotation: make the new one, switch the integrator, revoke the old one).
 */
export const serviceToken = pgTable(
  'service_token',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(300),
    /** The admin who made it; null when the operator command line did. */
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    unique('service_token_token_hash_unique').on(t.tokenHash),
    index('service_token_member_idx').on(t.workspaceId, t.memberId),
    check('service_token_name_length', sql`char_length(${t.name}) between 1 and 80`),
    check('service_token_rate_limit_range', sql`${t.rateLimitPerMinute} between 1 and 6000`),
    foreignKey({
      name: 'service_token_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'service_token_created_by_fk',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The scopes a token, grant or code may hold: one to four of the known words (`mcp-scopes.ts`). */
const SCOPES_SQL = sql.raw(
  "cardinality(scopes) between 1 and 4 and scopes <@ array['read','write','handoffs','admin']::text[]",
);

/**
 * A connection: one person let one client act as them in one workspace through the sign-in flow. Holds the
 * scopes that were granted (the role caps them again at every call), the client as the person saw it on the consent
 * page, and the rotating refresh credential (only hashes; the previous hash stays so a replay is recognised and ends
 * the connection). `expires_at` is the hard end of the connection, whatever the refresh credential says.
 */
export const mcpGrant = pgTable(
  'mcp_grant',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    /** An `https` URL (a client metadata document) or a sealed `dcr_` registration. */
    clientId: text('client_id').notNull(),
    clientKind: text('client_kind').notNull(),
    /** Shown on the consent page and in "via <client>"; sanitized by the writer. */
    clientName: text('client_name').notNull(),
    redirectHost: text('redirect_host').notNull(),
    scopes: text('scopes').array().$type<McpScope[]>().notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    refreshHash: text('refresh_hash'),
    previousRefreshHash: text('previous_refresh_hash'),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }),
  },
  (t) => [
    // Target of the composite foreign keys of member_token and oauth_code.
    unique('mcp_grant_workspace_id_unique').on(t.workspaceId, t.id),
    unique('mcp_grant_refresh_hash_unique').on(t.refreshHash),
    index('mcp_grant_member_idx').on(t.workspaceId, t.memberId),
    // The token endpoint finds a replayed refresh credential through the previous hash, under a row lock.
    index('mcp_grant_previous_refresh_idx').on(t.previousRefreshHash),
    check('mcp_grant_client_kind', sql`${t.clientKind} in ('cimd', 'dcr')`),
    check('mcp_grant_client_id_length', sql`char_length(${t.clientId}) <= 2048`),
    check('mcp_grant_client_name_length', sql`char_length(${t.clientName}) between 1 and 64`),
    check('mcp_grant_redirect_host_length', sql`char_length(${t.redirectHost}) between 1 and 255`),
    check('mcp_grant_scopes', SCOPES_SQL),
    foreignKey({
      name: 'mcp_grant_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A bearer token of a person, for the MCP endpoint only: a personal token the person made in their settings
 * (`kind = 'personal'`, has a name, no grant) or the short access token of a connection (`kind = 'oauth'`, has a grant).
 * Only the SHA-256 of the secret is stored; `prefix` (its first 10 characters) lets a person tell tokens apart.
 * `scopes` is what was granted: each call applies the person's current role on top (`effectiveScopes`).
 */
export const memberToken = pgTable(
  'member_token',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    kind: text('kind').$type<'personal' | 'oauth'>().notNull(),
    grantId: uuid('grant_id'),
    name: text('name'),
    prefix: text('prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    scopes: text('scopes').array().$type<McpScope[]>().notNull(),
    rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(120),
    /** The person who made it (the owner of a personal token); null for an access token. */
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    unique('member_token_token_hash_unique').on(t.tokenHash),
    index('member_token_member_idx').on(t.workspaceId, t.memberId),
    // Deleting or revoking a grant finds its tokens through this; so does the cascade.
    index('member_token_grant_idx').on(t.workspaceId, t.grantId),
    check('member_token_kind', sql`${t.kind} in ('personal', 'oauth')`),
    check('member_token_grant_by_kind', sql`(${t.kind} = 'personal') = (${t.grantId} is null)`),
    check('member_token_personal_name', sql`${t.kind} <> 'personal' or ${t.name} is not null`),
    check(
      'member_token_name_length',
      sql`${t.name} is null or char_length(${t.name}) between 1 and 80`,
    ),
    check('member_token_scopes', SCOPES_SQL),
    check('member_token_rate_limit_range', sql`${t.rateLimitPerMinute} between 1 and 6000`),
    check('member_token_expires_after_created', sql`${t.expiresAt} > ${t.createdAt}`),
    foreignKey({
      name: 'member_token_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'member_token_grant_fk',
      columns: [t.workspaceId, t.grantId],
      foreignColumns: [mcpGrant.workspaceId, mcpGrant.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'member_token_created_by_fk',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * An authorization code of the sign-in flow: single use, short lived, only its hash is stored. Read and written by
 * the token endpoint alone. `grant_id` is null until the connection exists; a code is useless once its grant is gone.
 */
export const oauthCode = pgTable(
  'oauth_code',
  {
    codeHash: text('code_hash').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    clientId: text('client_id').notNull(),
    clientKind: text('client_kind').notNull(),
    clientName: text('client_name').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    scopes: text('scopes').array().$type<McpScope[]>().notNull(),
    resource: text('resource').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    grantId: uuid('grant_id'),
  },
  (t) => [
    index('oauth_code_member_idx').on(t.workspaceId, t.memberId),
    index('oauth_code_grant_idx').on(t.workspaceId, t.grantId),
    check('oauth_code_challenge_length', sql`char_length(${t.codeChallenge}) = 43`),
    check('oauth_code_client_kind', sql`${t.clientKind} in ('cimd', 'dcr')`),
    check('oauth_code_scopes', SCOPES_SQL),
    foreignKey({
      name: 'oauth_code_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'oauth_code_grant_fk',
      columns: [t.workspaceId, t.grantId],
      foreignColumns: [mcpGrant.workspaceId, mcpGrant.id],
    }).onDelete('cascade'),
  ],
);

/**
 * One row per call a connected client made to the MCP endpoint (who, which token and connection, which client name,
 * which tool, how it went, how long): never the arguments or the result. No foreign key to the token or the grant, so
 * a row outlives them; the cleanup job removes rows after 90 days.
 */
export const mcpCall = pgTable(
  'mcp_call',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    tokenId: uuid('token_id').notNull(),
    grantId: uuid('grant_id'),
    clientName: text('client_name').notNull(),
    tool: text('tool').notNull(),
    outcome: text('outcome')
      .$type<'ok' | 'tool_error' | 'refused' | 'rate_limited' | 'error'>()
      .notNull(),
    durationMs: integer('duration_ms').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('mcp_call_workspace_created_idx').on(t.workspaceId, t.createdAt),
    index('mcp_call_member_created_idx').on(t.workspaceId, t.memberId, t.createdAt),
    check(
      'mcp_call_outcome',
      sql`${t.outcome} in ('ok', 'tool_error', 'refused', 'rate_limited', 'error')`,
    ),
    check('mcp_call_tool_length', sql`char_length(${t.tool}) between 1 and 128`),
    check('mcp_call_client_name_length', sql`char_length(${t.clientName}) between 1 and 64`),
    check('mcp_call_duration', sql`${t.durationMs} >= 0`),
    foreignKey({
      name: 'mcp_call_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A pending, accepted or revoked invitation. Only the SHA-256 of the link token is stored. One pending invite per
 * email per workspace (the partial unique index); a revoked or accepted one frees the email again.
 */
export const invite = pgTable(
  'invite',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    email: text('email').notNull(),
    role: memberRole('role').notNull(),
    locale: locale('locale').notNull().default('en'),
    tokenHash: text('token_hash').notNull(),
    invitedBy: uuid('invited_by').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedMemberId: uuid('accepted_member_id'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    // Target of invite_team's composite foreign key.
    unique('invite_workspace_id_unique').on(t.workspaceId, t.id),
    index('invite_token_hash_idx').on(t.tokenHash),
    uniqueIndex('invite_pending_email_unique')
      .on(t.workspaceId, t.email)
      .where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null`),
    check('invite_email_normalised', sql`${t.email} = lower(btrim(${t.email}))`),
    foreignKey({
      name: 'invite_invited_by_fk',
      columns: [t.workspaceId, t.invitedBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'invite_accepted_member_fk',
      columns: [t.workspaceId, t.acceptedMemberId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The teams an invited person joins on acceptance. */
export const inviteTeam = pgTable(
  'invite_team',
  {
    workspaceId: uuid('workspace_id').notNull(),
    inviteId: uuid('invite_id').notNull(),
    teamId: uuid('team_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.inviteId, t.teamId] }),
    foreignKey({
      name: 'invite_team_invite_fk',
      columns: [t.workspaceId, t.inviteId],
      foreignColumns: [invite.workspaceId, invite.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'invite_team_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Admin actions, one row each, written in the same transaction as the action. `actor_member_id` is null for a
 * system action. Metadata holds scalars only (ids, roles, counts); the action and target type are one of
 * `AUDIT_ACTIONS` and `AUDIT_TARGET_TYPES`, enforced by `recordAudit`.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    actorMemberId: uuid('actor_member_id'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: uuid('target_id'),
    metadata: jsonb('metadata')
      .$type<Record<string, string | number | boolean | null>>()
      .notNull()
      .default({}),
    createdAt: createdAt(),
  },
  (t) => [
    // NULLS FIRST is what `order by created_at desc` asks for, so the newest-first read uses this index.
    index('audit_log_workspace_created_idx').on(t.workspaceId, t.createdAt.desc().nullsFirst()),
    foreignKey({
      name: 'audit_log_actor_fk',
      columns: [t.workspaceId, t.actorMemberId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * One row per changed field of an issue (and one per label, relation, subscriber or link change): who, through which
 * client, what. A description change keeps `field = 'description'` and no values: text history is not kept in P1.
 * `actor_id` is null for a system change.
 */
export const issueActivity = pgTable(
  'issue_activity',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    actorId: uuid('actor_id'),
    client: activityClient('client').notNull(),
    /** The name of the connected client behind `client = 'mcp'`, as the person granted it ("via Example client"). */
    clientName: text('client_name'),
    type: text('type').notNull(),
    field: text('field'),
    fromValue: jsonb('from_value'),
    toValue: jsonb('to_value'),
    createdAt: createdAt(),
  },
  (t) => [
    index('issue_activity_issue_created_idx').on(t.issueId, t.createdAt),
    check(
      'issue_activity_client_name_length',
      sql`${t.clientName} is null or char_length(${t.clientName}) between 1 and 64`,
    ),
    foreignKey({
      name: 'issue_activity_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'issue_activity_actor_fk',
      columns: [t.workspaceId, t.actorId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * The transactional outbox (spec section 11): every state change writes its event in the same transaction. Never synced;
 * delivery and the pull API come later. `subject_id` is polymorphic (no foreign key); the envelope is built on read.
 *
 * `seq` is the per-workspace position of the event in commit order. Writers insert it null; the deferred constraint
 * trigger `event_assign_seq` (see migration 0009) numbers the transaction's rows as the commit starts, so a reader that
 * has seen number N has seen every committed event below N. It stays nullable because NOT NULL cannot be deferred:
 * a test pins that no committed row is null. `ord` is the insertion order and only ranks the rows of one transaction.
 * A transaction that writes events must run at read committed: at repeatable read or serializable its commit fails with
 * 40001 when another transaction numbered the same workspace after its snapshot. Only read only transactions may use
 * those levels (a test checks the server code).
 */
export const event = pgTable(
  'event',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    teamId: uuid('team_id'),
    type: text('type').notNull(),
    version: smallint('version').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    actorId: uuid('actor_id'),
    client: activityClient('client').notNull(),
    clientName: text('client_name'),
    subjectType: text('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    seq: bigint('seq', { mode: 'number' }),
    ord: bigint('ord', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
  },
  (t) => [
    index('event_workspace_occurred_idx').on(t.workspaceId, t.occurredAt, t.id),
    uniqueIndex('event_workspace_seq_unique').on(t.workspaceId, t.seq),
    // Holds only the rows of transactions that have not committed yet: the trigger finds its own rows through it.
    index('event_unnumbered_idx').on(t.workspaceId).where(sql`${t.seq} is null`),
    check(
      'event_client_name_length',
      sql`${t.clientName} is null or char_length(${t.clientName}) between 1 and 64`,
    ),
    foreignKey({
      name: 'event_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
    foreignKey({
      name: 'event_actor_fk',
      columns: [t.workspaceId, t.actorId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * One row per workspace that has events: the last number handed out and the highest number the retention job removed
 * (everything at or below `pruned_through` is gone). Written only by the `event_assign_seq` trigger and the prune job.
 */
export const eventSequence = pgTable('event_sequence', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspace.id),
  lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
  prunedThrough: bigint('pruned_through', { mode: 'number' }).notNull().default(0),
});

/**
 * A (source, external id, url) triple on any object, for idempotent imports and links back. An external id is used once
 * per source in a workspace, and a subject has one reference per source. `source` is a lower-case slug.
 */
export const externalRef = pgTable(
  'external_ref',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    subjectType: text('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    source: text('source').notNull(),
    externalId: text('external_id').notNull(),
    url: text('url'),
    /**
     * What the last import saw in the source, per field: a fingerprint, or the sorted ids of a set. The next import
     * compares it with the source and with the row here to tell who changed what. Null for a reference made by hand.
     */
    base: jsonb('base').$type<Record<string, string | string[]>>(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('external_ref_source_id_unique').on(t.workspaceId, t.source, t.externalId),
    unique('external_ref_subject_source_unique').on(
      t.workspaceId,
      t.subjectType,
      t.subjectId,
      t.source,
    ),
    check('external_ref_source_format', sql`${t.source} ~ '^[a-z0-9][a-z0-9._-]{0,63}$'`),
    check('external_ref_url_scheme', sql`${t.url} is null or ${t.url} ~ '^https?://'`),
  ],
);

/**
 * The stored answer of a create that carried an `Idempotency-Key`: the same actor and key with the same request body
 * gets this response again. Rows older than 24 hours are removed (`cleanupExpiredRows`).
 */
export const idempotencyKey = pgTable(
  'idempotency_key',
  {
    workspaceId: uuid('workspace_id').notNull(),
    actorId: uuid('actor_id').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: smallint('status').notNull(),
    response: jsonb('response').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.actorId, t.key] }),
    index('idempotency_key_created_idx').on(t.createdAt),
    check('idempotency_key_length', sql`char_length(${t.key}) between 1 and 128`),
    foreignKey({
      name: 'idempotency_key_actor_fk',
      columns: [t.workspaceId, t.actorId],
      foreignColumns: [member.workspaceId, member.id],
    }).onDelete('cascade'),
  ],
);

/** Saved filters and display options, personal or shared. Table only: the logic arrives with the issue views. */
export const savedView = pgTable(
  'saved_view',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    teamId: uuid('team_id'),
    ownerId: uuid('owner_id'),
    name: text('name').notNull(),
    filters: jsonb('filters').$type<Record<string, unknown>>().notNull().default({}),
    display: jsonb('display').$type<Record<string, unknown>>().notNull().default({}),
    shared: boolean('shared').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'saved_view_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
    foreignKey({
      name: 'saved_view_owner_fk',
      columns: [t.workspaceId, t.ownerId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** Pre-filled issue fields a person starts from. Table only: the logic arrives with the issue creation form. */
export const issueTemplate = pgTable(
  'issue_template',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    teamId: uuid('team_id'),
    name: text('name').notNull(),
    fields: jsonb('fields').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'issue_template_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
  ],
);

/**
 * A comment on an issue. Threads are one level deep: a reply points at a top-level comment of the same issue (the
 * composite parent key makes a parent of another issue impossible; the service refuses a reply to a reply). Only a
 * thread root resolves. `reactions` maps an emoji to the member ids that used it, changed under the row lock. A deleted
 * comment is a tombstone: `deleted_at` set, `body` blank and its edit rows removed, so no deleted text survives.
 */
export const comment = pgTable(
  'comment',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    parentId: uuid('parent_id'),
    authorId: uuid('author_id').notNull(),
    body: text('body').notNull(),
    reactions: jsonb('reactions').$type<Record<string, string[]>>().notNull().default({}),
    createdAt: createdAt(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    // Target of the parent key and of the edit history: a comment is found by (workspace, issue, id).
    unique('comment_workspace_issue_id_unique').on(t.workspaceId, t.issueId, t.id),
    index('comment_issue_created_idx').on(t.issueId, t.createdAt, t.id),
    check('comment_reactions_object', sql`jsonb_typeof(${t.reactions}) = 'object'`),
    check('comment_parent_not_self', sql`${t.parentId} <> ${t.id}`),
    check('comment_resolve_roots_only', sql`${t.resolvedAt} is null or ${t.parentId} is null`),
    check('comment_body_length', sql`char_length(${t.body}) <= 20000`),
    foreignKey({
      name: 'comment_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'comment_parent_fk',
      columns: [t.workspaceId, t.issueId, t.parentId],
      foreignColumns: [t.workspaceId, t.issueId, t.id],
    }),
    foreignKey({
      name: 'comment_author_fk',
      columns: [t.workspaceId, t.authorId],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'comment_resolved_by_fk',
      columns: [t.workspaceId, t.resolvedBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The previous body of an edited comment, one row per change. Never synced; read over REST by people who see the issue. */
export const commentEdit = pgTable(
  'comment_edit',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    commentId: uuid('comment_id').notNull(),
    body: text('body').notNull(),
    editedBy: uuid('edited_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('comment_edit_comment_created_idx').on(t.commentId, t.createdAt, t.id),
    foreignKey({
      name: 'comment_edit_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'comment_edit_comment_fk',
      columns: [t.workspaceId, t.issueId, t.commentId],
      foreignColumns: [comment.workspaceId, comment.issueId, comment.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'comment_edit_editor_fk',
      columns: [t.workspaceId, t.editedBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The two states of an upload: the row exists as soon as the browser may send the file, and is ready once verified. */
export const ATTACHMENT_STATUSES = ['pending', 'ready'] as const;
export type AttachmentStatus = (typeof ATTACHMENT_STATUSES)[number];

/**
 * A file attached to an issue. The file itself lives in object storage under `storage_key`, which is never synced and
 * never shown to a client: reads go through a signed URL minted after the permission check. The row is `pending` until
 * the server has checked the stored object (size, type, first bytes), then `ready`; only ready rows sync.
 */
export const attachment = pgTable(
  'attachment',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    uploaderId: uuid('uploader_id').notNull(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    storageKey: text('storage_key').notNull().unique(),
    status: text('status', { enum: ATTACHMENT_STATUSES }).notNull().default('pending'),
    createdAt: createdAt(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
  },
  (t) => [
    index('attachment_issue_idx').on(t.issueId),
    // The cleanup job finds old pending rows here.
    index('attachment_status_created_idx').on(t.status, t.createdAt),
    check('attachment_size_range', sql`${t.sizeBytes} between 1 and 26214400`),
    check('attachment_file_name_length', sql`char_length(${t.fileName}) between 1 and 200`),
    check('attachment_status_known', sql`${t.status} in ('pending', 'ready')`),
    check(
      'attachment_ready_at_matches_status',
      sql`(${t.status} = 'ready') = (${t.readyAt} is not null)`,
    ),
    foreignKey({
      name: 'attachment_issue_fk',
      columns: [t.workspaceId, t.teamId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.teamId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'attachment_uploader_fk',
      columns: [t.workspaceId, t.uploaderId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * A document of a team, optionally attached to a project. Edits are last-writer-wins; the previous title
 * and body of a changed document go to `document_revision`. Archived documents stay readable.
 */
export const document = pgTable(
  'document',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    createdBy: uuid('created_by').notNull(),
    updatedBy: uuid('updated_by').notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    // A document of a project keeps its own team (one of the project's teams): its permissions are the team's.
    projectId: uuid('project_id'),
  },
  (t) => [
    unique('document_workspace_team_id_unique').on(t.workspaceId, t.teamId, t.id),
    index('document_team_updated_idx').on(t.teamId, t.updatedAt),
    index('document_project_idx').on(t.projectId).where(sql`${t.projectId} is not null`),
    foreignKey({
      name: 'document_project_fk',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }),
    check('document_title_length', sql`char_length(${t.title}) between 1 and 255`),
    check('document_body_length', sql`char_length(${t.body}) <= 100000`),
    foreignKey({
      name: 'document_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
    foreignKey({
      name: 'document_created_by_fk',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'document_updated_by_fk',
      columns: [t.workspaceId, t.updatedBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The title and body a document had before an edit, one row per change. Never synced; read over REST. */
export const documentRevision = pgTable(
  'document_revision',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    documentId: uuid('document_id').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    editedBy: uuid('edited_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('document_revision_document_created_idx').on(t.documentId, t.createdAt, t.id),
    foreignKey({
      name: 'document_revision_document_fk',
      columns: [t.workspaceId, t.teamId, t.documentId],
      foreignColumns: [document.workspaceId, document.teamId, document.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'document_revision_editor_fk',
      columns: [t.workspaceId, t.editedBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The last handoff number given out in a workspace, so numbers (`H-<n>`) are consecutive per workspace. */
export const handoffCounter = pgTable('handoff_counter', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspace.id),
  lastNumber: bigint('last_number', { mode: 'number' }).notNull().default(0),
});

/**
 * A handoff: text, an optional project tag, a reply thread and a link to an issue, sent by one person to others. It is
 * private to the sender and the recipients (owners and admins included) and belongs to the workspace, not a team.
 * `release_at` is the end of the undo window; `released_at` stays null until the release job publishes it, and only
 * then do events, notifications and email exist. `canceled_at` hides it from the recipients. The links to a reply
 * target and an issue are cleared, not blocked, when the target goes away.
 *
 * Migration note: the two `set null` foreign keys below are composite, and a plain `ON DELETE SET NULL` would also null
 * `workspace_id`. `migrations/0011_handoffs.sql` therefore carries a column-list form, `ON DELETE SET NULL ("reply_to_id")`
 * and `("issue_id")`, written by hand because the generator cannot emit it. Keep it if the migration is regenerated,
 * squashed or renumbered.
 */
export const handoff = pgTable(
  'handoff',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    number: integer('number').notNull(),
    senderId: uuid('sender_id').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    message: text('message'),
    project: text('project'),
    replyToId: uuid('reply_to_id'),
    issueId: uuid('issue_id'),
    createdAt: createdAt(),
    releaseAt: timestamp('release_at', { withTimezone: true }).notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
  },
  (t) => [
    unique('handoff_workspace_number_unique').on(t.workspaceId, t.number),
    // Target of the reply link and of the recipient rows.
    unique('handoff_workspace_id_unique').on(t.workspaceId, t.id),
    index('handoff_sender_created_idx').on(t.senderId, t.createdAt),
    // The release job finds the handoffs whose window has closed here.
    index('handoff_unreleased_idx').on(t.releaseAt).where(sql`${t.releasedAt} is null`),
    check('handoff_title_length', sql`char_length(${t.title}) between 1 and 200`),
    check('handoff_body_length', sql`char_length(${t.body}) <= 100000`),
    check('handoff_message_length', sql`char_length(${t.message}) <= 200`),
    check('handoff_project_format', sql`${t.project} ~ '^[A-Za-z0-9._-]{1,64}$'`),
    check(
      'handoff_released_after_created',
      sql`${t.releasedAt} is null or ${t.releasedAt} >= ${t.createdAt}`,
    ),
    foreignKey({
      name: 'handoff_sender_fk',
      columns: [t.workspaceId, t.senderId],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'handoff_reply_to_fk',
      columns: [t.workspaceId, t.replyToId],
      foreignColumns: [t.workspaceId, t.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'handoff_issue_fk',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.id],
    }).onDelete('set null'),
  ],
);

/**
 * One row per person a handoff was sent to: their step (`status`), when it changed, and the sender's nudges. A close
 * made by the sender keeps status `done` and sets `closed_by_sender_at`; the recipient may reopen it. The nudge columns
 * are written only by the nudge service, under a lock of this row.
 */
export const handoffRecipient = pgTable(
  'handoff_recipient',
  {
    handoffId: uuid('handoff_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    status: text('status', { enum: HANDOFF_STATUSES }).notNull().default('new'),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }).notNull().defaultNow(),
    downloadedAt: timestamp('downloaded_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    closedBySenderAt: timestamp('closed_by_sender_at', { withTimezone: true }),
    nudgeCount: integer('nudge_count').notNull().default(0),
    lastNudgedAt: timestamp('last_nudged_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: 'handoff_recipient_pk', columns: [t.handoffId, t.memberId] }),
    index('handoff_recipient_member_status_idx').on(t.memberId, t.status),
    index('handoff_recipient_done_idx').on(t.workspaceId, t.doneAt),
    check(
      'handoff_recipient_status_known',
      sql`${t.status} in ('new', 'downloaded', 'working', 'done')`,
    ),
    check(
      'handoff_recipient_closed_needs_done',
      sql`${t.closedBySenderAt} is null or ${t.status} = 'done'`,
    ),
    foreignKey({
      name: 'handoff_recipient_handoff_fk',
      columns: [t.workspaceId, t.handoffId],
      foreignColumns: [handoff.workspaceId, handoff.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'handoff_recipient_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The two states of a handoff file: the row exists as soon as the browser may send it, and is ready once verified. */
export const HANDOFF_FILE_STATUSES = ['pending', 'ready'] as const;
export type HandoffFileStatus = (typeof HANDOFF_FILE_STATUSES)[number];

/**
 * A file of a handoff (a folder is a set of files with relative paths). It is staged by its uploader first, with
 * `handoff_id` null, and joins the handoff when that is sent. The bytes live in object storage under `storage_key`,
 * which is never shown to a client: reads go through a signed URL minted after the permission check. Any file type is
 * kept, stored as `application/octet-stream` and only ever downloaded. `path_key` is the folded path: two files of one
 * handoff cannot share it, so names that differ only in case or Unicode normalisation do not collide on a download.
 * Limits (per file, per handoff) are checked by the service against its settings; the checks here only bound the data.
 */
export const handoffAttachment = pgTable(
  'handoff_attachment',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    handoffId: uuid('handoff_id'),
    uploaderId: uuid('uploader_id').notNull(),
    path: text('path').notNull(),
    pathKey: text('path_key').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    contentType: text('content_type').notNull().default('application/octet-stream'),
    storageKey: text('storage_key').notNull().unique(),
    status: text('status', { enum: HANDOFF_FILE_STATUSES }).notNull().default('pending'),
    createdAt: createdAt(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
  },
  (t) => [
    // A null handoff never collides (a staged file is checked against the others when it is attached).
    unique('handoff_attachment_path_unique').on(t.handoffId, t.pathKey),
    index('handoff_attachment_uploader_idx').on(t.uploaderId, t.status, t.createdAt),
    index('handoff_attachment_handoff_idx').on(t.handoffId),
    // The cleanup job finds old pending rows here.
    index('handoff_attachment_status_created_idx').on(t.status, t.createdAt),
    check('handoff_attachment_size_range', sql`${t.sizeBytes} between 1 and 5368709120`),
    check('handoff_attachment_path_length', sql`char_length(${t.path}) between 1 and 500`),
    check('handoff_attachment_content_type', sql`${t.contentType} = 'application/octet-stream'`),
    check('handoff_attachment_status_known', sql`${t.status} in ('pending', 'ready')`),
    // A file inside a handoff has been verified: only a ready file can be attached.
    check(
      'handoff_attachment_attached_is_ready',
      sql`${t.handoffId} is null or ${t.status} = 'ready'`,
    ),
    check(
      'handoff_attachment_ready_at_matches_status',
      sql`(${t.status} = 'ready') = (${t.readyAt} is not null)`,
    ),
    foreignKey({
      name: 'handoff_attachment_handoff_fk',
      columns: [t.workspaceId, t.handoffId],
      foreignColumns: [handoff.workspaceId, handoff.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'handoff_attachment_uploader_fk',
      columns: [t.workspaceId, t.uploaderId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * One notification for one person, made by the consumer of the outbox (never by the code that changed the thing). The
 * unique `(recipient_id, dedupe_key)` is what makes the consumer safe to repeat: a second run writes nothing twice.
 * `data` holds ids and short enums only, never a title or a text: those are read when the list is read, so a rename or
 * a lost permission shows through. The links to an issue and a handoff cascade, so a deleted object leaves no orphan.
 */
export const notification = pgTable(
  'notification',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    recipientId: uuid('recipient_id').notNull(),
    kind: text('kind').notNull(),
    actorId: uuid('actor_id'),
    issueId: uuid('issue_id'),
    handoffId: uuid('handoff_id'),
    commentId: uuid('comment_id'),
    dedupeKey: text('dedupe_key').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    readAt: timestamp('read_at', { withTimezone: true }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [
    unique('notification_recipient_dedupe_unique').on(t.recipientId, t.dedupeKey),
    index('notification_recipient_created_idx').on(t.recipientId, t.createdAt.desc()),
    // The unread count and the unread list read this one.
    index('notification_recipient_unread_idx')
      .on(t.recipientId)
      .where(sql`${t.readAt} is null and ${t.archivedAt} is null`),
    foreignKey({
      name: 'notification_recipient_fk',
      columns: [t.workspaceId, t.recipientId],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'notification_actor_fk',
      columns: [t.workspaceId, t.actorId],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'notification_issue_fk',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issue.workspaceId, issue.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'notification_handoff_fk',
      columns: [t.workspaceId, t.handoffId],
      foreignColumns: [handoff.workspaceId, handoff.id],
    }).onDelete('cascade'),
  ],
);

/** A person's choice per kind: whether it shows in the app and whether it goes out as email. No row means the default. */
export const notificationPreference = pgTable(
  'notification_preference',
  {
    workspaceId: uuid('workspace_id').notNull(),
    memberId: uuid('member_id').notNull(),
    kind: text('kind').notNull(),
    inApp: boolean('in_app').notNull(),
    email: boolean('email').notNull(),
  },
  (t) => [
    primaryKey({ name: 'notification_preference_pk', columns: [t.memberId, t.kind] }),
    foreignKey({
      name: 'notification_preference_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** How far the notification consumer has read the outbox of a workspace (`event.seq`). One row per workspace. */
export const notificationCursor = pgTable('notification_cursor', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspace.id),
  lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
});

export const emailStatus = pgEnum('email_status', EMAIL_STATUSES);

/**
 * The queue of notification email, written by the notification consumer in the same transaction as the notification, so
 * there is no mail without a notification and none before a handoff is released. A row is a POINTER: it holds no address,
 * no subject and no text. The dispatcher reads the member and renders when it sends, so a changed address or language
 * applies, a deactivated member's mail is dropped and a lost permission sends nothing. While a row is being sent its
 * `next_attempt_at` is a lease a few minutes ahead, so a crash after the send retries once after the lease. The only text
 * column is `last_error_code`: a short code, never a message (a mail error message can echo an address).
 */
export const emailOutbox = pgTable(
  'email_outbox',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notification.id, { onDelete: 'cascade' }),
    recipientId: uuid('recipient_id').notNull(),
    status: emailStatus('status').notNull().default('pending'),
    attempts: smallint('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('email_outbox_notification_unique').on(t.notificationId),
    // The dispatcher reads the due rows of the whole queue here.
    index('email_outbox_due_idx').on(t.nextAttemptAt).where(sql`${t.status} = 'pending'`),
    check('email_outbox_attempts_range', sql`${t.attempts} >= 0`),
    check('email_outbox_error_code_length', sql`char_length(${t.lastErrorCode}) <= 64`),
    foreignKey({
      name: 'email_outbox_recipient_fk',
      columns: [t.workspaceId, t.recipientId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * A cycle of a team: a window of whole wall-clock weeks in the team's zone. Cycles are contiguous (each starts when the
 * one before ends) and store their instants, so history never moves when the team changes its settings. `started_at` and
 * `completed_at` are set by the scheduler.
 */
export const cycle = pgTable(
  'cycle',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    number: integer('number').notNull(),
    name: text('name'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    // The zone the window was computed in; the team's zone may change later.
    timezone: text('timezone').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('cycle_team_number_unique').on(t.teamId, t.number),
    unique('cycle_team_starts_unique').on(t.teamId, t.startsAt),
    // Targets of the composite foreign keys: the issue's (team, cycle) and the chart rows' (workspace, team, cycle).
    unique('cycle_team_id_unique').on(t.teamId, t.id),
    unique('cycle_workspace_team_id_unique').on(t.workspaceId, t.teamId, t.id),
    index('cycle_team_open_idx').on(t.teamId, t.endsAt).where(sql`${t.completedAt} is null`),
    check('cycle_window_order', sql`${t.endsAt} > ${t.startsAt}`),
    check('cycle_name_length', sql`${t.name} is null or char_length(${t.name}) between 1 and 80`),
    foreignKey({
      name: 'cycle_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
  ],
);

/** One row per cycle and day: the scope and the completed work at the end of that day, for the charts. */
export const cycleDay = pgTable(
  'cycle_day',
  {
    workspaceId: uuid('workspace_id').notNull(),
    teamId: uuid('team_id').notNull(),
    cycleId: uuid('cycle_id').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    scopeCount: integer('scope_count').notNull().default(0),
    scopePoints: integer('scope_points').notNull().default(0),
    completedCount: integer('completed_count').notNull().default(0),
    completedPoints: integer('completed_points').notNull().default(0),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.day] }),
    foreignKey({
      name: 'cycle_day_cycle_fk',
      columns: [t.workspaceId, t.teamId, t.cycleId],
      foreignColumns: [cycle.workspaceId, cycle.teamId, cycle.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A project spans one or more teams (`project_team`). A person sees it when they see at least one of its teams
 * (spec section 6); the milestone, updates and documents follow.
 */
export const project = pgTable(
  'project',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    name: text('name').notNull(),
    icon: text('icon'),
    summary: text('summary').notNull().default(''),
    content: text('content').notNull().default(''),
    leadId: uuid('lead_id'),
    status: projectStatus('status').notNull().default('backlog'),
    startDate: date('start_date', { mode: 'string' }),
    targetDate: date('target_date', { mode: 'string' }),
    health: projectHealth('health'),
    healthAt: timestamp('health_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [
    unique('project_workspace_id_unique').on(t.workspaceId, t.id),
    index('project_workspace_updated_idx').on(t.workspaceId, t.updatedAt, t.id),
    check('project_name_length', sql`char_length(${t.name}) between 1 and 120`),
    check('project_icon_length', sql`${t.icon} is null or char_length(${t.icon}) <= 32`),
    check('project_summary_length', sql`char_length(${t.summary}) <= 255`),
    check('project_content_length', sql`char_length(${t.content}) <= 100000`),
    check(
      'project_dates_order',
      sql`${t.targetDate} is null or ${t.startDate} is null or ${t.targetDate} >= ${t.startDate}`,
    ),
    foreignKey({
      name: 'project_lead_fk',
      columns: [t.workspaceId, t.leadId],
      foreignColumns: [member.workspaceId, member.id],
    }),
    foreignKey({
      name: 'project_created_by_fk',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** The teams a project belongs to. A team that still has issues or documents of the project cannot be removed (service rule). */
export const projectTeam = pgTable(
  'project_team',
  {
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    teamId: uuid('team_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.teamId] }),
    index('project_team_team_idx').on(t.teamId),
    foreignKey({
      name: 'project_team_project_fk',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'project_team_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [team.workspaceId, team.id],
    }),
  ],
);

/** The people on a project besides its lead. */
export const projectMember = pgTable(
  'project_member',
  {
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    memberId: uuid('member_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.memberId] }),
    foreignKey({
      name: 'project_member_project_fk',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'project_member_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

export const projectMilestone = pgTable(
  'project_milestone',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    targetDate: date('target_date', { mode: 'string' }),
    sortOrder: doublePrecision('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Target of the issue's (project, milestone) key: a milestone belongs to exactly one project.
    unique('project_milestone_project_id_unique').on(t.projectId, t.id),
    check('project_milestone_name_length', sql`char_length(${t.name}) between 1 and 120`),
    check('project_milestone_description_length', sql`char_length(${t.description}) <= 10000`),
    foreignKey({
      name: 'project_milestone_project_fk',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete('cascade'),
  ],
);

/** A status post on a project, with the health it declares. A deleted post stays as a tombstone (`deleted_at`). */
export const projectUpdate = pgTable(
  'project_update',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    authorId: uuid('author_id').notNull(),
    health: projectHealth('health').notNull(),
    body: text('body').notNull(),
    createdAt: createdAt(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    index('project_update_project_created_idx').on(t.projectId, t.createdAt.desc()),
    check('project_update_body_length', sql`char_length(${t.body}) <= 20000`),
    foreignKey({
      name: 'project_update_project_fk',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'project_update_author_fk',
      columns: [t.workspaceId, t.authorId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/** A group of projects (a theme or a quarter goal). Visible to everyone who is not a guest. */
export const initiative = pgTable(
  'initiative',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    ownerId: uuid('owner_id'),
    targetDate: date('target_date', { mode: 'string' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [
    unique('initiative_workspace_id_unique').on(t.workspaceId, t.id),
    check('initiative_name_length', sql`char_length(${t.name}) between 1 and 120`),
    check('initiative_description_length', sql`char_length(${t.description}) <= 10000`),
    foreignKey({
      name: 'initiative_owner_fk',
      columns: [t.workspaceId, t.ownerId],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

export const initiativeProject = pgTable(
  'initiative_project',
  {
    workspaceId: uuid('workspace_id').notNull(),
    initiativeId: uuid('initiative_id').notNull(),
    projectId: uuid('project_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.initiativeId, t.projectId] }),
    index('initiative_project_project_idx').on(t.projectId),
    foreignKey({
      name: 'initiative_project_initiative_fk',
      columns: [t.workspaceId, t.initiativeId],
      foreignColumns: [initiative.workspaceId, initiative.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'initiative_project_project_fk',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [project.workspaceId, project.id],
    }).onDelete('cascade'),
  ],
);

const sqlList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));

/**
 * The link to the tool an import reads from, one per workspace at a time (`ended_at` null). The key of that tool is
 * kept here only sealed (`key_ciphertext`, AES-256-GCM bound to this row), until the import ends, the connection is
 * dropped or `expires_at` passes; after that the column is null and the key has to be typed again. Never synced.
 */
export const importConnection = pgTable(
  'import_connection',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    source: text('source').$type<(typeof IMPORT_SOURCES)[number]>().notNull(),
    /** The organization on the other side, as that tool names it; shown to the admin to confirm the right one. */
    orgId: text('org_id').notNull(),
    orgName: text('org_name').notNull(),
    orgUrlKeys: text('org_url_keys').array().notNull().default(sql`'{}'::text[]`),
    /** The name of the person whose key it is, so the screen can say "connected as ...". */
    keyOwnerName: text('key_owner_name').notNull(),
    keyCiphertext: text('key_ciphertext'),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    // Target of the composite foreign key of a run.
    unique('import_connection_workspace_id_unique').on(t.workspaceId, t.id),
    // One open connection per workspace.
    uniqueIndex('import_connection_open_unique').on(t.workspaceId).where(sql`${t.endedAt} is null`),
    check('import_connection_source_known', sql`${t.source} in (${sqlList(IMPORT_SOURCES)})`),
    check(
      'import_connection_text_length',
      sql`char_length(${t.orgName}) <= 200 and char_length(${t.keyOwnerName}) <= 200`,
    ),
    foreignKey({
      name: 'import_connection_creator_fk',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * One pass over the source: a dry run (reads and plans, writes nothing outside the `import_*` tables) or an import.
 * `position` is where a restarted run picks up; `lease_until` is how a crashed run is told from a live one. A
 * workspace has at most one run that is queued, running or paused. `error_code` is a code, never a message.
 */
export const importRun = pgTable(
  'import_run',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    kind: text('kind').$type<(typeof IMPORT_RUN_KINDS)[number]>().notNull(),
    status: text('status')
      .$type<(typeof IMPORT_RUN_STATUSES)[number]>()
      .notNull()
      .default('queued'),
    phase: text('phase').$type<(typeof IMPORT_PHASES)[number]>().notNull().default('fetch'),
    position: jsonb('position').$type<Record<string, unknown>>().notNull().default({}),
    options: jsonb('options').$type<Record<string, unknown>>().notNull(),
    /** Hash of the options, so an import can tell that the dry run it follows was made with the same ones. */
    optionsHash: text('options_hash').notNull(),
    dryRunId: uuid('dry_run_id'),
    progress: jsonb('progress').$type<Record<string, unknown>>().notNull().default({}),
    summary: jsonb('summary').$type<Record<string, unknown>>(),
    startedBy: uuid('started_by').notNull(),
    createdAt: createdAt(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    errorCode: text('error_code'),
  },
  (t) => [
    // Target of the composite foreign keys of items, notes and the import that follows a dry run.
    unique('import_run_workspace_id_unique').on(t.workspaceId, t.id),
    // One run in flight per workspace.
    uniqueIndex('import_run_active_unique')
      .on(t.workspaceId)
      .where(sql`${t.status} in ('queued', 'running', 'paused')`),
    index('import_run_connection_idx').on(t.connectionId),
    check('import_run_kind_known', sql`${t.kind} in (${sqlList(IMPORT_RUN_KINDS)})`),
    check('import_run_status_known', sql`${t.status} in (${sqlList(IMPORT_RUN_STATUSES)})`),
    check('import_run_phase_known', sql`${t.phase} in (${sqlList(IMPORT_PHASES)})`),
    check('import_run_error_code_length', sql`char_length(${t.errorCode}) <= 64`),
    foreignKey({
      name: 'import_run_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [importConnection.workspaceId, importConnection.id],
    }),
    foreignKey({
      name: 'import_run_dry_run_fk',
      columns: [t.workspaceId, t.dryRunId],
      foreignColumns: [t.workspaceId, t.id],
    }),
    foreignKey({
      name: 'import_run_starter_fk',
      columns: [t.workspaceId, t.startedBy],
      foreignColumns: [member.workspaceId, member.id],
    }),
  ],
);

/**
 * Raw objects read from the source, kept until the run ends (or goes idle for 24 hours). Never synced, never shown.
 * `seq` is the order they arrived in, so a resumed run reads them back the same way.
 */
export const importItem = pgTable(
  'import_item',
  {
    workspaceId: uuid('workspace_id').notNull(),
    runId: uuid('run_id').notNull(),
    kind: text('kind').$type<(typeof STAGED_KINDS)[number]>().notNull(),
    externalId: text('external_id').notNull(),
    teamExternalId: text('team_external_id'),
    parentExternalId: text('parent_external_id'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.kind, t.externalId] }),
    index('import_item_run_kind_seq_idx').on(t.runId, t.kind, t.seq),
    check('import_item_kind_known', sql`${t.kind} in (${sqlList(STAGED_KINDS)})`),
    foreignKey({
      name: 'import_item_run_fk',
      columns: [t.workspaceId, t.runId],
      foreignColumns: [importRun.workspaceId, importRun.id],
    }).onDelete('cascade'),
  ],
);

/**
 * One line of a run's report: a blocker, a warning or an information, with a code and the scalars that fill its
 * sentence. Text is composed when it is shown, never stored. Kept with the run.
 */
export const importNote = pgTable(
  'import_note',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    runId: uuid('run_id').notNull(),
    code: text('code').notNull(),
    severity: text('severity').$type<(typeof IMPORT_NOTE_SEVERITIES)[number]>().notNull(),
    kind: text('kind').$type<(typeof IMPORT_KINDS)[number]>(),
    teamExternalId: text('team_external_id'),
    identifier: text('identifier'),
    url: text('url'),
    data: jsonb('data')
      .$type<Record<string, string | number | boolean | null>>()
      .notNull()
      .default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index('import_note_run_severity_code_idx').on(t.runId, t.severity, t.code),
    check('import_note_severity_known', sql`${t.severity} in (${sqlList(IMPORT_NOTE_SEVERITIES)})`),
    check('import_note_code_length', sql`char_length(${t.code}) between 1 and 64`),
    check(
      'import_note_kind_known',
      sql`${t.kind} is null or ${t.kind} in (${sqlList(IMPORT_KINDS)})`,
    ),
    foreignKey({
      name: 'import_note_run_fk',
      columns: [t.workspaceId, t.runId],
      foreignColumns: [importRun.workspaceId, importRun.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A file that a text holds as `embed:<uuid>`: an image or any other file pasted into an issue, a document, a project, a
 * project update or an initiative. The row exists before the file has arrived (the text is written once); the bytes
 * live in object storage under `storage_key`, never synced and never shown to a client. `source_key` is where the
 * file comes from (an upload address of the source, or `text:` plus a hash for a text kept as a file), checked here so
 * no row can ever name another host. The owner is not a foreign key (it can be any of five tables); access is checked
 * against the owner. Never synced.
 */
export const embeddedFile = pgTable(
  'embedded_file',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id),
    ownerType: text('owner_type').$type<(typeof EMBEDDED_FILE_OWNER_TYPES)[number]>().notNull(),
    ownerId: uuid('owner_id').notNull(),
    sourceKey: text('source_key').notNull(),
    fileName: text('file_name'),
    contentType: text('content_type').notNull().default('application/octet-stream'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    storageKey: text('storage_key'),
    status: text('status')
      .$type<(typeof EMBEDDED_FILE_STATUSES)[number]>()
      .notNull()
      .default('pending'),
    errorCode: text('error_code'),
    createdAt: createdAt(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
  },
  (t) => [
    unique('embedded_file_owner_source_unique').on(
      t.workspaceId,
      t.ownerType,
      t.ownerId,
      t.sourceKey,
    ),
    uniqueIndex('embedded_file_storage_key_unique')
      .on(t.storageKey)
      .where(sql`${t.storageKey} is not null`),
    index('embedded_file_owner_idx').on(t.workspaceId, t.ownerType, t.ownerId),
    index('embedded_file_status_idx').on(t.workspaceId, t.status),
    check(
      'embedded_file_owner_type_known',
      sql`${t.ownerType} in (${sqlList(EMBEDDED_FILE_OWNER_TYPES)})`,
    ),
    check('embedded_file_status_known', sql`${t.status} in (${sqlList(EMBEDDED_FILE_STATUSES)})`),
    check(
      'embedded_file_source_key_host',
      sql`${t.sourceKey} ~ '^(https://uploads\\.linear\\.app/|text:)'`,
    ),
    check('embedded_file_size_range', sql`${t.sizeBytes} is null or ${t.sizeBytes} >= 0`),
    check('embedded_file_error_code_length', sql`char_length(${t.errorCode}) <= 64`),
    check(
      'embedded_file_ready_complete',
      sql`${t.status} <> 'ready' or (${t.fileName} is not null and ${t.sizeBytes} is not null and ${t.storageKey} is not null)`,
    ),
  ],
);

export type WorkspaceRow = typeof workspace.$inferSelect;
export type MemberRow = typeof member.$inferSelect;
export type TeamRow = typeof team.$inferSelect;
export type TeamMemberRow = typeof teamMember.$inferSelect;
export type WorkflowStateRow = typeof workflowState.$inferSelect;
export type IssueRow = typeof issue.$inferSelect;
export type LabelRow = typeof label.$inferSelect;
export type IssueLabelRow = typeof issueLabel.$inferSelect;
export type IssueRelationRow = typeof issueRelation.$inferSelect;
export type IssueSubscriberRow = typeof issueSubscriber.$inferSelect;
export type IssueLinkRow = typeof issueLink.$inferSelect;
export type IssueActivityRow = typeof issueActivity.$inferSelect;
export type EventRow = typeof event.$inferSelect;
export type ExternalRefRow = typeof externalRef.$inferSelect;
export type IdempotencyKeyRow = typeof idempotencyKey.$inferSelect;
export type SavedViewRow = typeof savedView.$inferSelect;
export type IssueTemplateRow = typeof issueTemplate.$inferSelect;
export type CommentRow = typeof comment.$inferSelect;
export type CommentEditRow = typeof commentEdit.$inferSelect;
export type CycleRow = typeof cycle.$inferSelect;
export type CycleDayRow = typeof cycleDay.$inferSelect;
export type ProjectRow = typeof project.$inferSelect;
export type ProjectTeamRow = typeof projectTeam.$inferSelect;
export type ProjectMemberRow = typeof projectMember.$inferSelect;
export type ProjectMilestoneRow = typeof projectMilestone.$inferSelect;
export type ProjectUpdateRow = typeof projectUpdate.$inferSelect;
export type InitiativeRow = typeof initiative.$inferSelect;
export type InitiativeProjectRow = typeof initiativeProject.$inferSelect;
export type AttachmentRow = typeof attachment.$inferSelect;
export type DocumentRow = typeof document.$inferSelect;
export type DocumentRevisionRow = typeof documentRevision.$inferSelect;
export type HandoffRow = typeof handoff.$inferSelect;
export type HandoffRecipientRow = typeof handoffRecipient.$inferSelect;
export type HandoffAttachmentRow = typeof handoffAttachment.$inferSelect;
export type LoginTokenRow = typeof loginToken.$inferSelect;
export type SessionRow = typeof session.$inferSelect;
export type InviteRow = typeof invite.$inferSelect;
export type InviteTeamRow = typeof inviteTeam.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type ImportConnectionRow = typeof importConnection.$inferSelect;
export type ImportRunRow = typeof importRun.$inferSelect;
export type ImportItemRow = typeof importItem.$inferSelect;
export type ImportNoteRow = typeof importNote.$inferSelect;
export type EmbeddedFileRow = typeof embeddedFile.$inferSelect;
