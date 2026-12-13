// What a client sends to work the triage queue. The issue comes from the route, never from the body.
import { MAX_COMMENT_LENGTH } from '@torch/shared/mutations/comment';
import { z } from 'zod';

/** An id from a request: any case is accepted, the stored lower-case form is what the code compares. */
const id = z.guid().toLowerCase();

/** Accept: take the issue out of triage, into a state of the team (default: its first Todo, else Backlog) and to a person. */
export const acceptInput = z.strictObject({
  stateId: id.optional(),
  assigneeId: id.optional(),
});
export type AcceptInput = z.infer<typeof acceptInput>;

/** Decline: cancel the issue, with a comment on it when `comment` is given. */
export const declineInput = z.strictObject({
  comment: z.string().trim().min(1).max(MAX_COMMENT_LENGTH).optional(),
});
export type DeclineInput = z.infer<typeof declineInput>;

/** Duplicate: relate the issue to the one it repeats and cancel it. */
export const duplicateInput = z.strictObject({ duplicateOfIssueId: id });
export type DuplicateInput = z.infer<typeof duplicateInput>;

/** The body of `POST /issues/:issueId/triage`. */
export const triageActionInput = z.discriminatedUnion('action', [
  acceptInput.extend({ action: z.literal('accept') }),
  declineInput.extend({ action: z.literal('decline') }),
  duplicateInput.extend({ action: z.literal('duplicate') }),
]);
export type TriageActionInput = z.infer<typeof triageActionInput>;
