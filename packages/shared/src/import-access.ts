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
  'team_changed',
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
  /** Something with no team comes over: the table of who will see what does not cover it. One line per run. */
  'no_team_visibility',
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

// ---- What the import routes say and take (`/api/w/:ws/import...`) ----
//
// Every answer is personal to the person who asks and is sent with `Cache-Control: no-store`. A refusal is
// `{ error, message }` with one of `IMPORT_ERROR_CODES`. Nothing here ever holds the key of the source: it goes in once,
// in the body of `POST /import/connection`, and no answer returns it.

export const IMPORT_ERROR_CODES = [
  'unauthenticated',
  'forbidden',
  'not_found',
  'invalid_input',
  'rate_limited',
  /** The sign-in is older than an hour: sign in again, then repeat the action. */
  'sign_in_again',
  /** The source refused the key. */
  'unauthorized',
  /** The source did not answer, or answered something that is not what was asked for. */
  'unreachable',
  /** The source's limit is reached: try again in a few minutes. */
  'busy',
  /** The server runs with certificate checks turned off, so the key would go to an unverified host. */
  'tls_checks_off',
  /** An import follows a finished dry run made with the same options (and a confirmed exposure, if any). */
  'dry_run_needed',
  /** Another run of this workspace is queued, running or paused. */
  'run_active',
  /** The key opens another organization than the run it would resume. */
  'wrong_workspace',
  /** No key is held: type it again. */
  'key_needed',
  /** A team named to finish is not held. */
  'not_held',
  /** The key typed to resume a run does not see every team the run was started for. */
  'key_sees_less',
  /** The report holds an exposure about a team this person cannot see, so they cannot confirm it. */
  'exposure_hidden',
] as const;
export type ImportErrorCode = (typeof IMPORT_ERROR_CODES)[number];

/**
 * Why a run is not going on (`paused`) or has ended (`failed`). A code only, never a message of the source.
 * `unauthorized`, `key_expired`: type a key of the same organization to resume. `retry`: the source or the database did not
 * answer; the run picks itself up (`retry.at`). `blocked`: the report holds a blocker. `too_many_issues`: more than the
 * limit. `gave_up`: five retries did not help. `idle_expired`: nobody came back within a day. `starter_changed`: the person who started it may not any more.
 */
export const IMPORT_RUN_ERROR_CODES = [
  'unauthorized',
  'key_expired',
  'retry',
  'blocked',
  'too_many_issues',
  'gave_up',
  'idle_expired',
  /** The write step found people or a team different from what the plan was made on. */
  'people_changed',
  'team_changed',
  /** Whoever started the run is no longer an owner or an administrator. */
  'starter_changed',
] as const;
export type ImportRunErrorCode = (typeof IMPORT_RUN_ERROR_CODES)[number];

/** The steps each kind of run goes through, in order: a dry run reads and plans, an import does everything. */
export const IMPORT_RUN_PHASES: Record<ImportRunKind, readonly ImportPhase[]> = {
  dry_run: ['fetch', 'plan'],
  import: IMPORT_PHASES,
};

/** The key as the person typed it: 20 to 200 visible characters, nothing else (it goes into a header). */
const IMPORT_KEY_PATTERN = /^[\x21-\x7e]{20,200}$/;

export const importConnectInput = z.strictObject({
  apiKey: z.string().trim().regex(IMPORT_KEY_PATTERN, 'the key is 20 to 200 visible characters'),
});
export type ImportConnectInput = z.infer<typeof importConnectInput>;

const guid = z.guid().toLowerCase();

/** `dryRunId` is the dry run an import follows; it is required there (its absence is a 409, not a malformed body). */
export const importStartInput = z
  .strictObject({
    kind: z.enum(IMPORT_RUN_KINDS),
    options: importOptions,
    dryRunId: guid.optional(),
  })
  .refine((input) => input.kind === 'import' || input.dryRunId === undefined, {
    message: 'a dry run follows nothing',
    path: ['dryRunId'],
  });
export type ImportStartInput = z.infer<typeof importStartInput>;

export const importFinishInput = z.strictObject({
  teamIds: z.array(guid).min(1).max(IMPORT_MAX_TEAMS),
});
export type ImportFinishInput = z.infer<typeof importFinishInput>;

/** How many lines of a report one page holds, at most. */
export const IMPORT_NOTES_PAGE = 50;

export const importNotesQuery = z.strictObject({
  code: z.string().min(1).max(64).optional(),
  cursor: z.string().min(1).max(200).optional(),
});
export type ImportNotesQuery = z.infer<typeof importNotesQuery>;

/** A team of the source as the key sees it, for the person who typed the key to choose from. */
export type ImportSourceTeam = {
  id: string;
  key: string;
  name: string;
  visibility: 'public' | 'private' | 'restricted';
  /** Issues the team holds, archived ones included, the trash left out. */
  issues: number;
  members: number;
  retired: boolean;
};

export type ImportConnectionView = {
  id: string;
  /** The organization on the other side, so the person can check it is the right one. */
  orgName: string;
  orgUrlKeys: string[];
  /** The person whose key it is, on the other side ("connected as ..."). */
  keyOwnerName: string;
  createdAt: string;
  /** When the key is removed if nothing else removes it first. */
  expiresAt: string;
  /** False once an import has ended, the key was removed, or its day passed: type it again. */
  keyPresent: boolean;
  /** This person typed the key. */
  mine: boolean;
};

/** `POST /import/connection` -> 200. The teams are listed here only: nothing stores them, so a reload asks for the key again. */
export type ImportConnectAnswer = {
  connection: ImportConnectionView;
  teams: ImportSourceTeam[];
  /** The key owner is an administrator of the source, which an import does not need. */
  keyOwnerIsAdmin: boolean;
};

export type ImportRunView = {
  id: string;
  kind: ImportRunKind;
  status: ImportRunStatus;
  phase: ImportPhase;
  errorCode: ImportRunErrorCode | null;
  /** Set while `errorCode` is `retry`: which try this was and when the next one starts. */
  retry: { attempt: number; at: string } | null;
  dryRunId: string | null;
  options: ImportOptions;
  progress: ImportProgress;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** This person started it. */
  mine: boolean;
};

/** A team being moved: new issues are refused in it until somebody finishes the move. */
export type ImportHeldTeam = { id: string; key: string; name: string };

/** `GET /import` */
export type ImportState =
  | { enabled: false }
  | {
      enabled: true;
      /** Certificate checks are off on this server: the routes that send the key refuse (`tls_checks_off`). */
      tlsChecksOff: boolean;
      connection: ImportConnectionView | null;
      /** The run in flight, else the latest one. */
      run: ImportRunView | null;
      /** The newest finished dry run of the open connection that an import may still follow (under a day old). */
      dryRun: ImportRunView | null;
      /** The teams of this workspace that are held, as far as this person sees them. */
      heldTeams: ImportHeldTeam[];
      /** Held teams this person does not see: a number, nothing else. */
      hiddenHeldTeams: number;
    };

export type ImportReportTeam = {
  externalId: string;
  key: string;
  name: string;
  private: boolean;
  effectivePrivate: boolean;
  blocked: boolean;
  members: number;
  pending: number;
};

export type ImportReportPerson = {
  externalId: string;
  name: string;
  how: 'ref' | 'email' | 'override' | 'new' | 'service';
  active: boolean;
  mayJoinPrivate: boolean;
};

export type ImportReportExposure = {
  teamExternalId: string;
  /** Who will see the team here (member ids of people who can sign in). */
  sees: string[];
  extra: { memberId: string; name: string; why: 'no_linear_account' | 'cannot_see_it_there' }[];
  pending: string[];
};

/**
 * The summary of a finished plan, as one reader may see it. Counts are the whole run's. A team this person cannot see
 * (a private team they are not in, or one that is not public in the source and that they did not connect) is not listed
 * and is counted in `hiddenTeams`; the same holds for its exposure.
 */
export type ImportReport = {
  counts: ImportCounts;
  teams: ImportReportTeam[];
  hiddenTeams: number;
  people: ImportReportPerson[];
  peopleTotal: number;
  exposure: ImportReportExposure[];
  files: { count: number };
  /** Blockers of the whole run, hidden ones included: a run with one cannot start, whoever reads. */
  blockers: number;
  /** Per code of the report: how many lines this reader sees and how many are about something they cannot see. */
  noteCounts: ImportNoteCount[];
};

export type ImportNoteCount = { code: ImportNoteCode; visible: number; hidden: number };

/** `GET /import/runs/:id` -> 200. `report` is null until the plan has finished. */
export type ImportRunDetail = { run: ImportRunView; report: ImportReport | null };

/** A line of a report that this reader may see. A file's line names its object by our ids and carries no address. */
export type ImportNoteView = ImportNote & { id: string };

/** `GET /import/runs/:id/notes?code=&cursor=` -> 200 */
export type ImportNotesPage = {
  notes: ImportNoteView[];
  /** Lines of this selection that are about something this person cannot see: how many, and nothing else. */
  hidden: number;
  nextCursor: string | null;
};

/** `POST /import/runs` and `POST /import/runs/:id/cancel` -> 200 */
export type ImportRunAnswer = { run: ImportRunView };

/** `POST /import/finish` -> 200: the teams that are free of the hold now. */
export type ImportFinishAnswer = { finished: string[] };
