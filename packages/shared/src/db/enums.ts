// Value lists shared by the database schema and by code that must not pull the ORM into its bundle (the web
// validates admin inputs with these). `schema.ts` re-exports them: that is where the server imports them from.
export const MEMBER_ROLES = ['owner', 'admin', 'member', 'guest'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/** A person signs in; a service account is only ever reached through a bearer token (always a guest, never assigned). */
export const MEMBER_KINDS = ['person', 'service'] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

export const MEMBER_LOCALES = ['en', 'it'] as const;
export type MemberLocale = (typeof MEMBER_LOCALES)[number];

/** Stored once with a direction: `blocks` reads "issue blocks related issue"; "blocked by" is its inverse. */
export const ISSUE_RELATION_TYPES = ['blocks', 'related', 'duplicate'] as const;
export type IssueRelationType = (typeof ISSUE_RELATION_TYPES)[number];

/** How a change reached Torch. Derived from how the caller authenticated, never from a request header. */
export const ACTIVITY_CLIENTS = ['web', 'api', 'mcp', 'import', 'system'] as const;
export type ActivityClient = (typeof ACTIVITY_CLIENTS)[number];

export const WORKFLOW_STATE_TYPES = [
  'triage',
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
] as const;
export type WorkflowStateType = (typeof WORKFLOW_STATE_TYPES)[number];

/** A recipient's step on a handoff, in the order it normally happens (`new` is the start, `done` the end). */
export const HANDOFF_STATUSES = ['new', 'downloaded', 'working', 'done'] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

/** Where a queued notification email is: waiting (or being sent under a lease), delivered, or given up. */
export const EMAIL_STATUSES = ['pending', 'sent', 'failed'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

export const PROJECT_STATUSES = [
  'backlog',
  'planned',
  'started',
  'paused',
  'completed',
  'canceled',
] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const PROJECT_HEALTHS = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectHealth = (typeof PROJECT_HEALTHS)[number];

/** How a team sizes issues; drives the estimate picker and the weighting of the cycle charts. */
export const ESTIMATE_SCALES = ['off', 'linear', 'fibonacci', 'exponential'] as const;
export type EstimateScale = (typeof ESTIMATE_SCALES)[number];

/** The kinds of object an import reads, stages and writes (the staging table and the report use the same names). */
export const IMPORT_KINDS = [
  'user',
  'team',
  'state',
  'label',
  'cycle',
  'project',
  'milestone',
  'project_update',
  'initiative',
  'document',
  'issue',
  'relation',
  'comment',
  'link',
  'view',
  'template',
] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

/**
 * What is read from the source and staged: every counted kind, and three that are parts of a team or an initiative
 * (a membership, a project of an initiative, an update of an initiative). Those three are never counted or reported on
 * their own, so notes, counts and derived ids stay on `ImportKind`.
 */
export const STAGED_KINDS = [
  ...IMPORT_KINDS,
  'membership',
  'initiative_project',
  'initiative_update',
] as const;
export type StagedKind = (typeof STAGED_KINDS)[number];

/** The steps of one run, in the order they happen. */
export const IMPORT_PHASES = ['fetch', 'plan', 'write', 'publish', 'files', 'close'] as const;
export type ImportPhase = (typeof IMPORT_PHASES)[number];

export const IMPORT_RUN_KINDS = ['dry_run', 'import'] as const;
export type ImportRunKind = (typeof IMPORT_RUN_KINDS)[number];

/** `queued`, `running` and `paused` are the active ones: a workspace has at most one run in them. */
export const IMPORT_RUN_STATUSES = [
  'queued',
  'running',
  'paused',
  'done',
  'failed',
  'canceled',
] as const;
export type ImportRunStatus = (typeof IMPORT_RUN_STATUSES)[number];

export const IMPORT_NOTE_SEVERITIES = ['blocker', 'warning', 'info'] as const;
export type ImportNoteSeverity = (typeof IMPORT_NOTE_SEVERITIES)[number];

/** The products an import can come from, and the one a team can be "being moved from". */
export const IMPORT_SOURCES = ['linear'] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

/** The objects that can hold a file inside their text. */
export const EMBEDDED_FILE_OWNER_TYPES = [
  'issue',
  'document',
  'project',
  'project_update',
  'initiative',
] as const;
export type EmbeddedFileOwnerType = (typeof EMBEDDED_FILE_OWNER_TYPES)[number];

export const EMBEDDED_FILE_STATUSES = ['pending', 'ready', 'failed'] as const;
export type EmbeddedFileStatus = (typeof EMBEDDED_FILE_STATUSES)[number];
