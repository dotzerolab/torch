// What a handoff is made of, shared by the server and the web: no Node imports, nothing here touches the database.
import { z } from 'zod';
import { MAX_FILES_PER_HANDOFF } from './mutations/handoff-file.ts';

export { HANDOFF_STATUSES, type HandoffStatus } from './db/enums.ts';

/** How long a sent handoff is held back so the sender can take it back; nothing leaves before this has passed. */
export const UNDO_SEND_SECONDS = 60;

/** A sender nudges one recipient of one handoff at most once in this many seconds. */
export const NUDGE_INTERVAL_SECONDS = 3600;

/**
 * What the report puts under "to look at" (builder defaults): an open handoff older than `oldDays`, one nudged `nudges`
 * times or more, and one that has sat in `working` for `stuckDays` without a change.
 */
export const ATTENTION = { oldDays: 7, nudges: 3, stuckDays: 3 } as const;

/** Limits of a handoff, in characters (code points, as the database counts them). */
export const HANDOFF_LIMITS = {
  title: 200,
  body: 100_000,
  message: 200,
  project: 64,
  recipients: 50,
  attachments: MAX_FILES_PER_HANDOFF,
} as const;

/** A handoff project tag: letters, digits, dot, underscore and dash. */
export const HANDOFF_PROJECT = /^[A-Za-z0-9._-]{1,64}$/;

const id = z.guid().toLowerCase();

/** Code points, the unit of the database's `char_length` (a string's `length` counts UTF-16 units). */
const lengthOf = (value: string) => Array.from(value).length;
const atMost = (max: number) => (value: string) => value.length <= max || lengthOf(value) <= max;
const atLeast = (min: number) => (value: string) => min === 0 || lengthOf(value) >= min;
// Postgres text cannot hold a NUL; refusing it here keeps it a 400 instead of a database error.
const noNul = (value: string) => !value.includes('\u0000');
/** C0 and C1 controls and the bidirectional overrides: one space (a line break must not end a header or a line). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find controls
const ODD = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;
/** One line: every run of whitespace, control or bidirectional character becomes one space. */
export const oneLine = (value: string) => value.replace(ODD, ' ').replace(/\s+/g, ' ').trim();

const text = (max: number, min = 0) =>
  z
    .string()
    .refine(noNul, 'must not contain a NUL character')
    .transform((value) => value.trim())
    .refine(atLeast(min), `must have at least ${min} character`)
    .refine(atMost(max), `must have at most ${max} characters`);

const line = (max: number, min = 0) =>
  z
    .string()
    .refine(noNul, 'must not contain a NUL character')
    .transform(oneLine)
    .refine(atLeast(min), `must have at least ${min} character`)
    .refine(atMost(max), `must have at most ${max} characters`);

/**
 * A handoff to send. The title is one line; the message (a line shown in mail and lists) is optional and one line;
 * recipients are 1 to 50 people (a repeated id is merged by the service); `attachmentIds` are staged files of the sender
 * (up to 1000, a folder is a set of files), attached when the handoff is sent.
 */
export const sendHandoffInput = z.strictObject({
  title: line(HANDOFF_LIMITS.title, 1),
  body: text(HANDOFF_LIMITS.body).default(''),
  message: line(HANDOFF_LIMITS.message)
    .transform((value) => (value === '' ? undefined : value))
    .optional(),
  recipientIds: z.array(id).min(1).max(HANDOFF_LIMITS.recipients),
  project: text(HANDOFF_LIMITS.project)
    .refine(
      (value) => HANDOFF_PROJECT.test(value),
      'letters, digits, dot, underscore and dash only',
    )
    .optional(),
  replyToId: id.optional(),
  issueId: id.optional(),
  attachmentIds: z.array(id).max(HANDOFF_LIMITS.attachments).optional(),
});
export type SendHandoffInput = z.input<typeof sendHandoffInput>;
export type SendHandoffData = z.output<typeof sendHandoffInput>;
