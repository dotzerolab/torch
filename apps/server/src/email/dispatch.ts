// Sends the queued notification email. The queue row is a pointer; everything that goes into a mail is read and judged
// HERE, at send time, and the order is always the same:
//   1. claim the due rows (`email/outbox.ts`: `for update skip locked`, committed before anything is sent, a lease on each);
//   2. per row, in a short read-only transaction: the recipient must still be an active person with an address, and the
//      notification must still be visible to them by the SAME rule as the list in the app (`visibleIds`: a lost team, a
//      canceled or never-released handoff, a deleted subject all drop the mail); then the mail is rendered from what the
//      database says now, in the language and with the address the person has now;
//   3. send, outside any transaction, then mark the row. A failure keeps the library's error CODE only (the message can
//      echo an address) and waits by the backoff; the handoff and the notification are never touched.
// The send is at-least-once: a crash between the send and the mark sends the mail again once the lease has passed.
// Logs carry counts and row ids, never an address, a subject or a title.
import type { Brand } from '@torch/shared/brand';
import { handoff, member, notification } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { Mailer } from '../mail/mailer.ts';
import { isNotificationKind } from '../notifications/kinds.ts';
import { makeLookups } from '../notifications/lookups.ts';
import { toDtos, visibleIds } from '../notifications/service.ts';
import { claimDue, markFailed, markRetry, markSent } from './outbox.ts';
import { notificationLink, renderNotificationEmail } from './render.ts';

const DEFAULT_BATCH = 25;
const MAX_BATCH = 200;
/** The handoff kinds whose mail carries the sender's one-line message. */
const WITH_MESSAGE = new Set(['handoff_received', 'handoff_nudged']);

export type DispatchDeps = {
  brand: Brand;
  /** The public URL of the web app; every link in a mail starts with it. */
  appUrl: string;
  now?: () => Date;
  /** Rows per run (at most 200). */
  batch?: number;
  /** Narrows the run to one workspace (tests share a database); without it every workspace is served. */
  workspaceId?: string;
  /** One line per notable thing; ids and counts only. */
  log?: (line: string) => void;
};

export type DispatchResult = { sent: number; failed: number; retried: number };

type Prepared =
  | { ok: true; to: string; mail: { subject: string; text: string; html: string } }
  | { ok: false; code: 'no_recipient' | 'not_visible' };

/** The error code of a failed send: a short token from the mail library, or `send_failed`. Never the message. */
function sendErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'send_failed';
}

async function prepare(
  orm: Orm,
  deps: DispatchDeps,
  row: { id: string; workspaceId: string; notificationId: string; recipientId: string },
): Promise<Prepared> {
  return orm.transaction(async (tx) => {
    const [person] = await tx
      .select({
        email: member.email,
        locale: member.locale,
        kind: member.kind,
        deactivatedAt: member.deactivatedAt,
      })
      .from(member)
      .where(and(eq(member.workspaceId, row.workspaceId), eq(member.id, row.recipientId)));
    if (person?.kind !== 'person' || person.deactivatedAt !== null || !person.email) {
      return { ok: false, code: 'no_recipient' } as const;
    }
    const known = await makeLookups(tx, row.workspaceId).member(row.recipientId);
    if (!known) return { ok: false, code: 'no_recipient' } as const;

    const [stored] = await tx
      .select()
      .from(notification)
      .where(
        and(eq(notification.workspaceId, row.workspaceId), eq(notification.id, row.notificationId)),
      );
    if (!stored || stored.recipientId !== row.recipientId || !isNotificationKind(stored.kind)) {
      return { ok: false, code: 'not_visible' } as const;
    }
    // The rule of the list in the app, not a second copy of it.
    if (!(await visibleIds(tx, known.actor, [stored])).has(stored.id)) {
      return { ok: false, code: 'not_visible' } as const;
    }
    const [shown] = await toDtos(tx, known.actor, [stored]);
    if (!shown || (stored.issueId && !shown.issue) || (stored.handoffId && !shown.handoff)) {
      return { ok: false, code: 'not_visible' } as const;
    }

    let message: string | null = null;
    if (stored.handoffId && WITH_MESSAGE.has(stored.kind)) {
      const [found] = await tx
        .select({ message: handoff.message })
        .from(handoff)
        .where(and(eq(handoff.workspaceId, row.workspaceId), eq(handoff.id, stored.handoffId)));
      message = found?.message ?? null;
    }
    const identifier = shown.issue?.identifier ?? null;
    const mail = renderNotificationEmail({
      brand: deps.brand,
      locale: person.locale,
      kind: stored.kind,
      actorName: shown.actor?.name ?? null,
      title: shown.handoff?.title ?? shown.issue?.title ?? null,
      message,
      identifier,
      link: notificationLink(deps.appUrl, { kind: stored.kind, identifier }),
    });
    return { ok: true, to: person.email, mail } as const;
  });
}

/** Sends the mail that is due. One row's failure never stops the others. */
export async function dispatchDue(
  orm: Orm,
  mailer: Mailer,
  deps: DispatchDeps,
): Promise<DispatchResult> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.warn(line));
  const batch = Math.min(Math.max(1, deps.batch ?? DEFAULT_BATCH), MAX_BATCH);
  const result: DispatchResult = { sent: 0, failed: 0, retried: 0 };

  const { claimed, exhausted } = await claimDue(orm, {
    now: now(),
    batch,
    ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
  });
  result.failed += exhausted;

  for (const row of claimed) {
    try {
      const prepared = await prepare(orm, deps, row);
      if (!prepared.ok) {
        await markFailed(orm, row.id, prepared.code);
        result.failed += 1;
        continue;
      }
      try {
        await mailer.send({ to: prepared.to, ...prepared.mail });
      } catch (error) {
        const outcome = await markRetry(orm, row, sendErrorCode(error), now());
        result[outcome] += 1;
        continue;
      }
      result.sent += 1;
      await markSent(orm, row.id, now());
    } catch (error) {
      // The row keeps its lease and comes back after it; say which one and what kind of error, nothing else.
      log(
        `email: row ${row.id} could not be handled: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
  }
  return result;
}
