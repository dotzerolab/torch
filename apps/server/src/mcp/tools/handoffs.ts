// The handoff tools. A handoff is private to its parties, and a token reaches it only through the same service
// functions the app calls: every tool here finds what it needs with a reference resolver (an id or `H-12` the person is
// a party to, else "not found"), calls one service function and maps its refusal code. No tool repeats a rule about time,
// party or status: those live in the services.
//
// What never leaves a tool: a signed URL, a file name or the text of a message in a log line. Nothing here logs; the
// endpoint logs the tool name and the outcome only.
import { attachment_upload_url, handoff_cancel, handoff_send } from '@torch/mcp';
import { type Failure, refuse } from '../../handoffs/errors.ts';
import {
  completeHandoffFile,
  HANDOFF_UPLOAD_LIFETIME_SECONDS,
  initHandoffFile,
} from '../../handoffs/files/service.ts';
import { sendHandoff, undoSend } from '../../handoffs/send.ts';
import { cancelHandoff } from '../../handoffs/status.ts';
import { errorResponse } from '../../issues/errors.ts';
import { isUuid } from '../../util/uuid.ts';
import { type BoundTool, bindTool, type ToolOutcome } from '../context.ts';
import { resolveHandoffRef, resolveIssueRef, resolveMemberRef } from '../refs.ts';
import { uploadCurlLine } from './handoffs-curl.ts';

/** A service refusal as a tool failure: the service's own code and message; the wait of a nudge goes in the text. */
export async function refusedBy(failure: Failure): Promise<ToolOutcome> {
  const body = (await errorResponse(failure).json()) as { error: string; message: string };
  const wait = failure.details?.retryAfterSeconds;
  const limit = failure.details?.maxBytes;
  const extra =
    typeof wait === 'number'
      ? ` Try again in ${wait} seconds.`
      : typeof limit === 'number'
        ? ` The limit is ${limit} bytes.`
        : '';
  return { ok: false, error: body.error, message: `${body.message}${extra}` };
}

/** The answer for "no such thing, or not yours to see": the one the services give, word for word. */
export const notFound = () => refusedBy(refuse('not_found', 404));

const storageUnavailable = () => refusedBy(refuse('storage_unavailable', 503));

/** `H-12` of a handoff number. */
export const refOf = (number: number) => `H-${number}`;

const trimmed = (url: string) => url.replace(/\/+$/, '');
const urlOfHandoff = (appUrl: string, id: string) => `${trimmed(appUrl)}/inbox/handoffs/${id}`;

/** How many staged files are finished at once when a send completes them. */
const COMPLETE_AT_ONCE = 16;

export const handoffTools: readonly BoundTool[] = [
  bindTool(attachment_upload_url, async (ctx, input) => {
    if (!ctx.storage) return storageUnavailable();
    const started = await initHandoffFile(
      ctx.orm,
      ctx.storage,
      ctx.actor,
      {
        path: input.path,
        size: input.size,
        ...(input.contentType === undefined ? {} : { contentTypeHint: input.contentType }),
      },
      ctx.handoffLimits,
      { now: ctx.now },
    );
    if (!started.ok) return refusedBy(started);
    const { file, upload } = started.value;
    let curl: string;
    try {
      // The path the person named, as they wrote it: it is the file on their disk.
      curl = uploadCurlLine(upload, input.path);
    } catch {
      return storageUnavailable();
    }
    return {
      ok: true,
      data: {
        fileId: file.id,
        upload,
        expiresAt: new Date(
          ctx.now().getTime() + HANDOFF_UPLOAD_LIFETIME_SECONDS * 1000,
        ).toISOString(),
        curl,
      },
    };
  }),

  bindTool(handoff_send, async (ctx, input) => {
    // People: any that does not resolve (missing, hidden, not allowed to the caller) is named by its position only.
    const recipientIds: string[] = [];
    const unresolved: number[] = [];
    for (const [index, ref] of input.to.entries()) {
      const id = await resolveMemberRef(ctx.orm, ctx.actor, ref);
      if (id) recipientIds.push(id);
      else unresolved.push(index + 1);
    }
    if (unresolved.length > 0) {
      return {
        ok: false,
        error: 'invalid_input',
        message: `No person you can send to matches the recipients at position ${unresolved.join(', ')}.`,
      };
    }

    let issueId: string | undefined;
    if (input.issue !== undefined) {
      issueId = (await resolveIssueRef(ctx.orm, ctx.actor, input.issue)) ?? undefined;
      if (!issueId) return notFound();
    }
    let replyToId: string | undefined;
    if (input.replyTo !== undefined) {
      replyToId = (await resolveHandoffRef(ctx.orm, ctx.actor, input.replyTo)) ?? undefined;
      if (!replyToId) return notFound();
    }

    // Files: each staged file is finished first (a no-op for one that is ready). A file that is not the sender's own
    // staged file is the one uniform refusal of the services, whoever it belongs to and whether it exists.
    const attachmentIds = (input.attachments ?? []).map((id) => id.toLowerCase());
    if (attachmentIds.length > 0) {
      if (!ctx.storage) return storageUnavailable();
      const storage = ctx.storage;
      for (let from = 0; from < attachmentIds.length; from += COMPLETE_AT_ONCE) {
        const batch = attachmentIds.slice(from, from + COMPLETE_AT_ONCE);
        const results = await Promise.all(
          batch.map((id) =>
            isUuid(id)
              ? completeHandoffFile(ctx.orm, storage, ctx.actor, id, { now: ctx.now })
              : refuse('not_found', 404),
          ),
        );
        for (const result of results) {
          if (result.ok) continue;
          return result.code === 'not_found'
            ? refusedBy(refuse('invalid_attachment', 422))
            : refusedBy(result);
        }
      }
    }

    const sent = await sendHandoff(
      ctx.orm,
      ctx.actor,
      {
        title: input.title,
        body: input.body,
        recipientIds,
        ...(input.message === undefined ? {} : { message: input.message }),
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(issueId === undefined ? {} : { issueId }),
        ...(replyToId === undefined ? {} : { replyToId }),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      },
      // The key goes through as the person gave it: it lives in the namespace of the REST route, so a retry through
      // either door finds the first answer. Without one every call is a new send.
      {
        idempotencyKey: input.idempotency_key ?? crypto.randomUUID(),
        limits: ctx.handoffLimits,
        now: ctx.now,
      },
    );
    if (!sent.ok) return refusedBy(sent);
    const { id, number, releaseAt } = sent.value;
    return {
      ok: true,
      data: {
        handoff: { ref: refOf(number), id, url: urlOfHandoff(ctx.appUrl, id) },
        undoUntil: releaseAt,
      },
    };
  }),

  bindTool(handoff_cancel, async (ctx, input) => {
    const id = await resolveHandoffRef(ctx.orm, ctx.actor, input.handoff);
    if (!id) return notFound();
    // Inside the window the send is taken back as if it never happened; once the service says the window has closed,
    // the handoff is canceled. Which of the two applies is the services' rule, not this tool's.
    const options = { now: ctx.now, ...(ctx.storage ? { storage: ctx.storage } : {}) };
    const withdrawn = await undoSend(ctx.orm, ctx.actor, id, options);
    if (withdrawn.ok) return { ok: true, data: { withdrawn: true } };
    if (withdrawn.code !== 'already_released') return refusedBy(withdrawn);
    const canceled = await cancelHandoff(ctx.orm, ctx.actor, id, options);
    return canceled.ok ? { ok: true, data: { cancelled: true } } : refusedBy(canceled);
  }),
];
