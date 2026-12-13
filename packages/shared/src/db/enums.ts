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
