import type { Locale } from '@torch/shared/i18n';
import { t } from '@torch/shared/i18n';
import { ADMIN_ERROR_CODES, type AdminErrorCode } from '@torch/shared/mutations/admin';
import type { MutationErrorCode } from '@torch/shared/mutations/issue';
import { ApiError } from './api.ts';

const MUTATION_CODES: ReadonlySet<string> = new Set<MutationErrorCode | string>([
  'unauthenticated',
  'not_found',
  'forbidden',
  'invalid_input',
  'invalid_state',
  'triage_locked',
  'invalid_assignee',
  'parent_cycle',
  'relation_exists',
  'external_ref_exists',
  'idempotency_key_reused',
  'view_limit',
  'cycle_closed',
  'project_not_available',
  'milestone_mismatch',
  'team_moving',
]);

/**
 * What a person reads when a write was refused. The server's own texts are English developer fallbacks, so each
 * known code has an EN and IT text here; only a code this version of the web does not know shows the server text.
 * `subject` says what the refused write was: a 403 on an issue edit says whose issues a person may edit (a guest edits
 * only the ones they created), while a 403 on anything else (a saved view, a document) stays generic.
 */
export function mutationErrorMessage(locale: Locale, error: unknown, subject?: 'issue'): string {
  if (error instanceof ApiError) {
    if (error.code === 'forbidden' && subject === 'issue') {
      return t(locale, 'mutation.error.forbidden_issue');
    }
    if (MUTATION_CODES.has(error.code)) return t(locale, `mutation.error.${error.code}`);
    if (error.code === 'network') return t(locale, 'mutation.error.network');
    if (error.message) return error.message;
  }
  return t(locale, 'mutation.error.unknown');
}

/** The routes that change an issue itself or what hangs on it; comments, files and documents are other writes. */
const ISSUE_EDIT_PATH =
  /^\/api\/w\/[^/]+\/issues\/[^/]+(\/(archive|unarchive|relations|links|subscribers)(\/[^/]+)?)?$/;

/** Is this the path of a write that edits an issue? The outbox hands `mutationErrorMessage` the subject from it. */
export const issueEditPath = (path: string | undefined): boolean =>
  path !== undefined && ISSUE_EDIT_PATH.test(path);

/** The refusals of the workflow and label calls the settings screens add to the admin ones. */
const WORKFLOW_ERROR_CODES = [
  'invalid_reference',
  'workflow_state_name_taken',
  'workflow_state_required',
  'move_target_required',
  'label_name_taken',
] as const;
type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

const ADMIN_CODES: ReadonlySet<string> = new Set<string>([
  ...ADMIN_ERROR_CODES,
  ...WORKFLOW_ERROR_CODES,
]);

/** What a person reads for a refusal of an admin call (members, teams, invites). One text per code, in EN and IT. */
export function adminErrorMessage(
  locale: Locale,
  code: AdminErrorCode | WorkflowErrorCode,
): string {
  return t(locale, `admin.error.${code}`);
}

/**
 * The text for whatever an admin call threw: a known code gets its translation (the server's own text is an English
 * developer fallback), no answer at all says so, and a code this web does not know shows the server text.
 */
export function adminFailureMessage(locale: Locale, error: unknown): string {
  if (error instanceof ApiError) {
    if (ADMIN_CODES.has(error.code))
      return adminErrorMessage(locale, error.code as AdminErrorCode | WorkflowErrorCode);
    if (error.code === 'network') return t(locale, 'admin.error.network');
    if (error.message) return error.message;
  }
  return t(locale, 'admin.error.unknown');
}
