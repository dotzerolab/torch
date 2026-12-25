// What an import is, as the server, the runner and the settings screen all see it: the kinds of object, the steps of a run,
// the options an admin sends, and the lines of a report. No Node imports: this file reaches the browser bundle. The value
// lists the database checks live in `db/enums.ts` (the schema needs them too); they are re-exported here.
import { z } from 'zod';
import {
  IMPORT_KINDS,
  IMPORT_NOTE_SEVERITIES,
  IMPORT_PHASES,
  IMPORT_RUN_KINDS,
  IMPORT_RUN_STATUSES,
  type ImportKind,
  type ImportNoteSeverity,
  type ImportPhase,
  type ImportRunKind,
  type ImportRunStatus,
  STAGED_KINDS,
  type StagedKind,
} from './db/enums.ts';

export {
  IMPORT_KINDS,
  IMPORT_NOTE_SEVERITIES,
  IMPORT_PHASES,
  IMPORT_RUN_KINDS,
  IMPORT_RUN_STATUSES,
  type ImportKind,
  type ImportNoteSeverity,
  type ImportPhase,
  type ImportRunKind,
  type ImportRunStatus,
  STAGED_KINDS,
  type StagedKind,
};

/** Most teams one run can take, and the longest id of an object of the source (they are UUIDs; this is only a bound). */
export const IMPORT_MAX_TEAMS = 100;
const MAX_EXTERNAL_ID = 100;
/** Most people an admin can give an address for in one run. */
const MAX_EMAIL_OVERRIDES = 10_000;

const externalId = z.string().min(1).max(MAX_EXTERNAL_ID);
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

export type ImportOptions = {
  /** Teams of the source to bring over, by their id there. */
  teamIds: string[];
  /** The subset of `teamIds` that become private here. */
  privateTeamIds: string[];
  /** Source user id to the address that person has here, when the source does not give one or it is not theirs. */
  emailOverrides: Record<string, string>;
  /** The team that receives the documents that belong to the whole workspace, by its id in the source. */
  workspaceDocumentsTeamId: string | null;
  conflicts: 'keep_local' | 'take_source';
  /** The admin has seen who will see a team here and not there, and accepts it. */
  confirmExposure: boolean;
};

/** Strict: a key that is not listed is an error, never ignored. */
export const importOptions: z.ZodType<ImportOptions> = z
  .strictObject({
    teamIds: z.array(externalId).min(1).max(IMPORT_MAX_TEAMS),
    privateTeamIds: z.array(externalId).max(IMPORT_MAX_TEAMS),
    emailOverrides: z.record(externalId, email),
    workspaceDocumentsTeamId: externalId.nullable(),
    conflicts: z.enum(['keep_local', 'take_source']),
    confirmExposure: z.boolean(),
  })
  .superRefine((options, ctx) => {
    if (new Set(options.teamIds).size !== options.teamIds.length)
      ctx.addIssue({ code: 'custom', path: ['teamIds'], message: 'a team is listed twice' });
    if (new Set(options.privateTeamIds).size !== options.privateTeamIds.length)
      ctx.addIssue({ code: 'custom', path: ['privateTeamIds'], message: 'a team is listed twice' });
    const chosen = new Set(options.teamIds);
    if (options.privateTeamIds.some((id) => !chosen.has(id)))
      ctx.addIssue({
        code: 'custom',
        path: ['privateTeamIds'],
        message: 'a private team must be one of the chosen teams',
      });
    if (Object.keys(options.emailOverrides).length > MAX_EMAIL_OVERRIDES)
      ctx.addIssue({ code: 'custom', path: ['emailOverrides'], message: 'too many addresses' });
  });

/**
 * The lines of a report. A blocker stops the run from starting, a warning is something a person should read, an
 * information is only counted. The code names the sentence; the words are composed where the note is shown.
 */
export const IMPORT_NOTE_CODES = [
  // Blockers
  'team_key_taken',
  'team_key_invalid',
  'team_finished',
  'storage_off',
  'too_many_issues',
  'exposure',
  'email_twice',
  // Warnings
  'count_mismatch',
  'missing_in_source',
  'missing_too_many',
  'conflict',
  'changed_here_gone_there',
  'private_membership_pending',
  'private_initiative_skipped',
  'personal_document_skipped',
  'file_failed',
  'file_too_large',
  'value_shortened',
  'view_skipped',
  'template_skipped',
  'mention_unresolved',
  'reference_skipped',
  'unknown_value',
  'issue_shared_outside',
  // Information
  'person_not_joined',
  'person_suspended',
  'workspace_document_placed',
  'label_group_multi',
  'state_type_mapped',
  'estimate_rounded',
  'cooldown_ignored',
  'moved_into_text',
  'reaction_dropped',
  'not_imported',
  'deleted_here',
] as const;
export type ImportNoteCode = (typeof IMPORT_NOTE_CODES)[number];

export type ImportNote = {
  code: ImportNoteCode;
  severity: ImportNoteSeverity;
  kind: ImportKind | null;
  teamExternalId: string | null;
  identifier: string | null;
  url: string | null;
  data: Record<string, string | number | boolean | null>;
};

export type ImportProgress = {
  done: number;
  total: number | null;
  files: { ready: number; pending: number; failed: number; bytes: number };
  /** When a run that is waiting for the source's rate limit will go on. */
  waitingUntil: string | null;
};

export type ImportCounts = Record<
  ImportKind,
  { found: number; create: number; update: number; same: number; conflict: number; skipped: number }
>;
