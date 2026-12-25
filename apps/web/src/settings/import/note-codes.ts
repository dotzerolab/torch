// How the lines of a report are grouped on the screen. The server says only a code and a severity; which section a code belongs
// to is the screen's choice, so a code that is not listed here still shows, among the lines to look at.
import { IMPORT_NOTE_CODES, type ImportNoteCode } from '@torch/shared/import-access';

/** Lines that stop an import from starting. `exposure` has its own table, so it is not listed as a group. */
export const BLOCKER_CODES: readonly ImportNoteCode[] = [
  'team_key_taken',
  'team_key_invalid',
  'team_finished',
  'storage_off',
  'too_many_issues',
  'email_twice',
];

/** Lines a person should read: something may be missing or was changed on the way. */
export const ATTENTION_CODES: readonly ImportNoteCode[] = [
  'count_mismatch',
  'missing_in_source',
  'missing_too_many',
  'changed_here_gone_there',
  'private_membership_pending',
  'file_failed',
  'file_too_large',
  'value_shortened',
  'mention_unresolved',
  'unknown_value',
  'issue_shared_outside',
];

/** What an import leaves behind, and why. */
export const SKIPPED_CODES: readonly ImportNoteCode[] = [
  'private_initiative_skipped',
  'personal_document_skipped',
  'view_skipped',
  'template_skipped',
  'reference_skipped',
  'reaction_dropped',
  'not_imported',
];

/** Lines that are only counted. */
export const INFO_CODES: readonly ImportNoteCode[] = [
  'person_not_joined',
  'person_suspended',
  'workspace_document_placed',
  'label_group_multi',
  'state_type_mapped',
  'estimate_rounded',
  'cooldown_ignored',
  'moved_into_text',
  'deleted_here',
];

/** The code with its own table, and the one that is the table of who will see what. */
export const CONFLICT_CODE: ImportNoteCode = 'conflict';

/** Every code the screen asks the server for, once: the report has no count per code, so each one is asked. */
export const NOTE_CODES_TO_ASK: readonly ImportNoteCode[] = IMPORT_NOTE_CODES.filter(
  (code) => code !== 'exposure',
);

const placed = new Set<ImportNoteCode>([
  ...BLOCKER_CODES,
  ...ATTENTION_CODES,
  ...SKIPPED_CODES,
  ...INFO_CODES,
  CONFLICT_CODE,
  'exposure',
]);
/** A code a newer server adds that this list does not know yet: shown with the lines to look at. */
export const UNPLACED_CODES: readonly ImportNoteCode[] = IMPORT_NOTE_CODES.filter(
  (code) => !placed.has(code),
);
