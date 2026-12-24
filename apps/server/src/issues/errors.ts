// The refusals of the issue API. Every answer that is not a success has the body `{ error, message, details? }`:
// `error` is a stable code a client switches on, `message` is a developer-facing English text, `details` (optional)
// carries machine-readable context such as the field that was refused. Documented once, in docs/api/issues.md.
export const ISSUE_ERROR_CODES = [
  'unauthenticated',
  'forbidden',
  'not_found',
  'invalid_input',
  'invalid_reference',
  // Kept from the first issue mutation: the web already shows a text for each.
  'invalid_state',
  'invalid_assignee',
  'parent_cycle',
  'issue_archived',
  'relation_exists',
  'external_ref_exists',
  'idempotency_key_reused',
  'label_name_taken',
  'workflow_state_name_taken',
  'workflow_state_required',
  'move_target_required',
  // Cycle, project and milestone of an issue.
  'cycle_closed',
  'project_not_available',
  'milestone_mismatch',
  // Projects.
  'team_in_use',
  // The triage queue.
  'not_in_triage',
  'no_target_state',
  'triage_locked',
  // Comments, attachments and documents.
  'comment_deleted',
  'document_archived',
  'file_too_large',
  'file_type_not_allowed',
  'file_rejected',
  'storage_unavailable',
  'too_many_attachments',
  'rate_limited',
  // Search.
  'search_timeout',
  // Templates.
  'template_limit',
  // Saved views.
  'view_limit',
  // The event feed.
  'cursor_expired',
  // The integrator API.
  'idempotency_key_required',
  // Handoffs.
  'invalid_recipient',
  'already_released',
  'not_released',
  'invalid_transition',
  'nudge_too_soon',
  'invalid_attachment',
  'file_too_large_to_read',
  'not_text',
  // Moving a workspace in from another tool.
  'team_moving',
] as const;
/** The refusals only handoffs answer. Their screens arrive with the Inbox, which adds the texts the web check wants. */
export const HANDOFF_ERROR_CODES: readonly IssueErrorCode[] = [
  'invalid_recipient',
  'already_released',
  'not_released',
  'invalid_transition',
  'nudge_too_soon',
  'invalid_attachment',
  'file_too_large_to_read',
  'not_text',
];
/** Codes only the integrator API answers: no screen of the web app shows them. */
export const INTEGRATOR_ONLY_ERROR_CODES: readonly IssueErrorCode[] = [
  'cursor_expired',
  'idempotency_key_required',
];
/** The refusal of a team that is being moved in. Its text for the web arrives with the import screen. */
export const IMPORT_ERROR_CODES: readonly IssueErrorCode[] = ['team_moving'];
export type IssueErrorCode = (typeof ISSUE_ERROR_CODES)[number];

export type IssueApiError = {
  code: IssueErrorCode;
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 503;
  message?: string;
  details?: Record<string, unknown>;
};

/** The same words on every surface that refuses a create in a held team, whatever builds the answer. */
export const TEAM_MOVING_MESSAGE =
  'This team is still being moved. Create the issue in the old tool until the move is finished.';

const MESSAGES: Record<IssueErrorCode, string> = {
  unauthenticated: 'Sign in to continue.',
  forbidden: 'You cannot do this in this team.',
  not_found: 'Not found.',
  invalid_input: 'The request is not valid.',
  invalid_reference: 'A referenced id does not exist or cannot be used here.',
  invalid_state: "The state does not belong to the issue's team.",
  invalid_assignee: 'The assignee must be an active member who can see the issue.',
  parent_cycle: 'An issue cannot be its own ancestor.',
  issue_archived: 'An archived issue cannot be changed. Unarchive it first.',
  relation_exists: 'These issues already have this relation.',
  external_ref_exists: 'An issue with this external reference already exists.',
  idempotency_key_reused: 'This Idempotency-Key was already used with a different request.',
  label_name_taken: 'A label with this name already exists here.',
  workflow_state_name_taken: 'A state with this name already exists in the team.',
  workflow_state_required:
    'A team keeps at least one backlog or unstarted state and one completed state.',
  move_target_required: 'This state has issues: say where they move with moveIssuesTo.',
  cycle_closed: 'This cycle is completed. Choose another cycle, or none.',
  project_not_available: 'This project cannot take issues of this team.',
  milestone_mismatch: 'The milestone must belong to the issue’s project.',
  team_in_use: 'This team still has issues or documents in the project. Move or remove them first.',
  not_in_triage: 'This issue is not in the triage queue.',
  no_target_state: 'The team has no state to move this issue to.',
  triage_locked:
    'A guest cannot move an issue out of triage. A member of the team decides where it goes.',
  comment_deleted: 'This comment was deleted.',
  document_archived: 'An archived document cannot be changed. Unarchive it first.',
  file_too_large: 'The file is larger than the size limit.',
  file_type_not_allowed: 'This type of file is not allowed.',
  file_rejected: 'The uploaded file did not match what was declared and was removed.',
  storage_unavailable: 'File storage is not available. Try again later.',
  too_many_attachments: 'This issue has reached its limit of attachments or pending uploads.',
  rate_limited: 'Too many requests. Try again in a moment.',
  search_timeout: 'The search took too long. Try fewer or more specific words.',
  template_limit: 'A team keeps at most 50 templates. Delete one to make room.',
  view_limit: 'A person keeps at most 100 views in a team. Delete one to make room.',
  cursor_expired:
    'The cursor is older than the events that are kept. Read the issues again and start from after=latest.',
  idempotency_key_required:
    'Send an Idempotency-Key header (1 to 128 visible characters) with every write.',
  invalid_recipient: 'A recipient does not exist or cannot receive handoffs from you.',
  already_released: 'The undo window of this handoff has closed.',
  not_released: 'This handoff has not been released yet.',
  invalid_transition: 'A status cannot go back to an earlier step.',
  nudge_too_soon: 'This person was nudged less than an hour ago.',
  invalid_attachment: 'A file cannot be attached to this handoff.',
  file_too_large_to_read: 'This file is too large to read as text. Download it instead.',
  not_text: 'This file is not text. Download it instead.',
  team_moving: TEAM_MOVING_MESSAGE,
};

// Every answer is about one person's data: nothing may be kept by a browser or a proxy.
const NO_STORE = { 'Cache-Control': 'no-store' };

/** The text of a refusal that carries none of its own. */
export const messageOf = (code: IssueErrorCode): string => MESSAGES[code];

/** The response of a refusal: `{ error, message, details? }` with the status of the error. */
export function errorResponse(error: IssueApiError): Response {
  return Response.json(
    {
      error: error.code,
      message: error.message ?? MESSAGES[error.code],
      ...(error.details ? { details: error.details } : {}),
    },
    { status: error.status, headers: NO_STORE },
  );
}

/** Thrown inside a transaction to abort it with a refusal: the rollback takes everything the call wrote with it. */
export class IssueRefusal extends Error {
  readonly error: IssueApiError;
  constructor(error: IssueApiError) {
    super(error.code);
    this.error = error;
  }
}

export const refusal = (
  code: IssueErrorCode,
  status: IssueApiError['status'],
  extra: Pick<IssueApiError, 'message' | 'details'> = {},
): IssueRefusal => new IssueRefusal({ code, status, ...extra });

/** A referenced id (state, assignee, label, parent, subscriber) that does not exist or cannot be used here. */
export const invalidReference = (field: string): IssueRefusal =>
  refusal('invalid_reference', 422, {
    message: `${field} refers to something that does not exist or cannot be used here.`,
    details: { field },
  });
