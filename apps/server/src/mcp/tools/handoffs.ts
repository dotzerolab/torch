// The handoff tools. A handoff is private to its parties, and a token reaches it only through the same service
// functions the app calls: every tool here finds what it needs with a reference resolver (an id or `H-12` the person is
// a party to, else "not found"), calls one service function and maps its refusal code. No tool repeats a rule about time,
// party or status: those live in the services.
//
// What never leaves a tool: a signed URL, a file name or the text of a message in a log line. Nothing here logs; the
// endpoint logs the tool name and the outcome only.
import {
  attachment_upload_url,
  handoff_cancel,
  handoff_close_for,
  handoff_get,
  handoff_inbox,
  handoff_nudge,
  handoff_read_file,
  handoff_send,
  handoff_sent,
  handoff_set_status,
  listShare,
} from '@torch/mcp';
import { type Failure, refuse } from '../../handoffs/errors.ts';
import { findReadableFile, getDownloadManifest } from '../../handoffs/files/read.ts';
import {
  completeHandoffFile,
  HANDOFF_UPLOAD_LIFETIME_SECONDS,
  initHandoffFile,
} from '../../handoffs/files/service.ts';
import { readHandoffText } from '../../handoffs/files/text.ts';
import { nudgeHandoff } from '../../handoffs/nudge.ts';
import { listInbox, listSent, takeHandoff } from '../../handoffs/query.ts';
import { sendHandoff, undoSend } from '../../handoffs/send.ts';
import { cancelHandoff, closeFor, setRecipientStatus } from '../../handoffs/status.ts';
import { errorResponse } from '../../issues/errors.ts';
import { isUuid } from '../../util/uuid.ts';
import { type BoundTool, bindTool, type ToolOutcome } from '../context.ts';
import { resolveHandoffRef, resolveIssueRef, resolveMemberRef } from '../refs.ts';
import { notFound } from './failure.ts';
import { uploadCurlLine } from './handoffs-curl.ts';
import { refOf, toItem } from './handoffs-shape.ts';

/** A service refusal as a tool failure: the service's own code and message; the wait of a nudge is a field and is in the text. */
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
  return {
    ok: false,
    error: body.error,
    message: `${body.message}${extra}`,
    ...(typeof wait === 'number' ? { retryAfterSeconds: wait } : {}),
  };
}

const storageUnavailable = () => refusedBy(refuse('storage_unavailable', 503));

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
    // What the send points at comes first: a handoff or an issue the sender may not see is the one "not found", before
    // anything about the recipients is looked at.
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

  bindTool(handoff_inbox, async (ctx, input) => {
    const page = await listInbox(ctx.orm, ctx.actor, {
      includeClosed: input.all,
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    if (!page.ok) return refusedBy(page);
    // The texts of the whole answer share one total (`list-text.ts`).
    const text = input.detail ? listShare(page.value.handoffs.map((dto) => dto.body)) : 'none';
    return {
      ok: true,
      data: {
        items: page.value.handoffs.map((dto) => toItem(dto, ctx.actor.memberId, text)),
        nextCursor: page.value.nextCursor,
      },
    };
  }),

  bindTool(handoff_sent, async (ctx, input) => {
    const page = await listSent(ctx.orm, ctx.actor, {
      includeClosed: input.all,
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    if (!page.ok) return refusedBy(page);
    // The texts of the whole answer share one total (`list-text.ts`).
    const text = input.detail ? listShare(page.value.handoffs.map((dto) => dto.body)) : 'none';
    return {
      ok: true,
      data: {
        items: page.value.handoffs.map((dto) => toItem(dto, ctx.actor.memberId, text)),
        nextCursor: page.value.nextCursor,
      },
    };
  }),

  bindTool(handoff_get, async (ctx, input) => {
    const id = await resolveHandoffRef(ctx.orm, ctx.actor, input.handoff);
    if (!id) return notFound();
    // The take is the service's: a recipient's own step moves from new to downloaded, the sender's does not.
    const taken = await takeHandoff(ctx.orm, ctx.actor, id, { now: ctx.now });
    if (!taken.ok) return refusedBy(taken);
    const dto = taken.value;
    let files: { id: string; path: string; size: number; url: string | null }[] =
      dto.attachments.map(({ id: fileId, path, size }) => ({ id: fileId, path, size, url: null }));
    if (dto.attachments.length > 0) {
      if (!ctx.storage) return storageUnavailable();
      const manifest = await getDownloadManifest(ctx.orm, ctx.storage, ctx.actor, id, {
        now: ctx.now,
      });
      if (manifest.ok) files = manifest.value.files;
      // Not open to download yet (the sender looking at it inside the window): the list without links.
      else if (manifest.code !== 'not_found') return refusedBy(manifest);
    }
    return {
      ok: true,
      data: {
        handoff: toItem(dto, ctx.actor.memberId, 'whole'),
        files,
        totalBytes: files.reduce((sum, file) => sum + file.size, 0),
      },
    };
  }),

  bindTool(handoff_set_status, async (ctx, input) => {
    const id = await resolveHandoffRef(ctx.orm, ctx.actor, input.handoff);
    if (!id) return notFound();
    const moved = await setRecipientStatus(ctx.orm, ctx.actor, id, input.status, { now: ctx.now });
    if (!moved.ok) return refusedBy(moved);
    return {
      ok: true,
      data: { status: moved.value.status, statusChangedAt: moved.value.statusChangedAt },
    };
  }),

  bindTool(handoff_close_for, async (ctx, input) => {
    const id = await resolveHandoffRef(ctx.orm, ctx.actor, input.handoff);
    if (!id) return notFound();
    let recipientIds: string[] | undefined;
    if (input.recipients) {
      recipientIds = [];
      for (const ref of input.recipients) {
        const person = await resolveMemberRef(ctx.orm, ctx.actor, ref);
        if (!person) return refusedBy(refuse('invalid_recipient', 422));
        recipientIds.push(person);
      }
    }
    const closed = await closeFor(ctx.orm, ctx.actor, id, recipientIds, { now: ctx.now });
    return closed.ok ? { ok: true, data: closed.value } : refusedBy(closed);
  }),

  bindTool(handoff_nudge, async (ctx, input) => {
    const id = await resolveHandoffRef(ctx.orm, ctx.actor, input.handoff);
    if (!id) return notFound();
    let recipientId: string | undefined;
    if (input.recipient !== undefined) {
      recipientId = (await resolveMemberRef(ctx.orm, ctx.actor, input.recipient)) ?? undefined;
      if (!recipientId) return refusedBy(refuse('invalid_recipient', 422));
    }
    // The hourly limit per recipient is the service's: its refusal and its two lists are the answer.
    const nudged = await nudgeHandoff(ctx.orm, ctx.actor, id, recipientId, { now: ctx.now });
    return nudged.ok ? { ok: true, data: nudged.value } : refusedBy(nudged);
  }),

  bindTool(handoff_read_file, async (ctx, input) => {
    const fileId = input.file.toLowerCase();
    // The same checks as a download link: a party of an open handoff, else the one "not found".
    const found = await findReadableFile(ctx.orm, ctx.actor, fileId);
    if (!found.ok) return refusedBy(found);
    if (!ctx.storage) return storageUnavailable();
    const read = await readHandoffText(ctx.orm, ctx.storage, ctx.actor, fileId);
    if (!read.ok) return refusedBy(read);
    return {
      ok: true,
      data: { path: found.value.path, text: read.value.text, truncated: read.value.truncated },
    };
  }),
];
