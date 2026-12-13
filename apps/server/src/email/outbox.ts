// The mail queue: the only writer is the notification consumer (`queueEmails`, inside its transaction), the only reader the
// dispatcher (`claimDue` and the marks below). A row is a pointer to a notification and holds no address, subject or text.
import { emailOutbox, notificationPreference } from '@torch/shared/db/schema';
import { and, asc, eq, inArray, lte, type SQL, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import {
  isNotificationKind,
  NOTIFICATION_KINDS,
  type NotificationKind,
} from '../notifications/kinds.ts';

/** A sending claim lasts this long: a process that dies after the claim retries once the lease has passed. */
export const LEASE_MINUTES = 5;
/** A mail is sent at most this many times (a claim that crashed counts as one). */
export const MAX_ATTEMPTS = 5;
/** The wait after the n-th failed attempt, in minutes; the fifth failure is final, so there is no fifth wait. */
export const BACKOFF_MINUTES = [1, 5, 30, 120] as const;

export const minutesAfter = (from: Date, minutes: number) =>
  new Date(from.getTime() + minutes * 60_000);

/**
 * Queues the mail of the notifications that were JUST made (the consumer passes only the rows its insert returned, so a
 * repeated run queues nothing twice) for the people whose choice for the kind has email on; no stored choice means the
 * default of the kind. One row per notification (`email_outbox_notification_unique` is the second guard).
 */
export async function queueEmails(
  tx: Tx,
  workspaceId: string,
  made: readonly { id: string; recipientId: string; kind: string }[],
): Promise<number> {
  if (made.length === 0) return 0;
  const people = [...new Set(made.map((row) => row.recipientId))];
  const stored = await tx
    .select({
      memberId: notificationPreference.memberId,
      kind: notificationPreference.kind,
      email: notificationPreference.email,
    })
    .from(notificationPreference)
    .where(
      and(
        eq(notificationPreference.workspaceId, workspaceId),
        inArray(notificationPreference.memberId, people),
      ),
    );
  const choice = new Map(stored.map((row) => [`${row.memberId}\u0000${row.kind}`, row.email]));
  const wanted = made.filter(
    (row) =>
      isNotificationKind(row.kind) &&
      (choice.get(`${row.recipientId}\u0000${row.kind}`) ??
        NOTIFICATION_KINDS[row.kind as NotificationKind].defaults.email),
  );
  if (wanted.length === 0) return 0;
  const inserted = await tx
    .insert(emailOutbox)
    .values(
      wanted.map((row) => ({
        workspaceId,
        notificationId: row.id,
        recipientId: row.recipientId,
      })),
    )
    .onConflictDoNothing({ target: emailOutbox.notificationId })
    .returning({ id: emailOutbox.id });
  return inserted.length;
}

export type Claimed = {
  id: string;
  workspaceId: string;
  notificationId: string;
  recipientId: string;
  /** Counts this claim. */
  attempts: number;
};

/**
 * Takes the due rows for sending: `for update skip locked`, so two dispatchers never take the same row, and the claim
 * COMMITS before anything is sent. Each taken row has its attempt counted and `next_attempt_at` moved to the end of the
 * lease; a process that dies after this has the row come back after the lease, once, and a send that keeps killing its
 * process runs out of attempts instead of looping. A row that has used every attempt is closed here, unsent.
 */
export async function claimDue(
  orm: Orm,
  opts: { now: Date; batch: number; workspaceId?: string },
): Promise<{ claimed: Claimed[]; exhausted: number }> {
  return orm.transaction(async (tx) => {
    const conditions: SQL[] = [
      eq(emailOutbox.status, 'pending'),
      lte(emailOutbox.nextAttemptAt, opts.now),
    ];
    if (opts.workspaceId) conditions.push(eq(emailOutbox.workspaceId, opts.workspaceId));
    const due = await tx
      .select({
        id: emailOutbox.id,
        workspaceId: emailOutbox.workspaceId,
        notificationId: emailOutbox.notificationId,
        recipientId: emailOutbox.recipientId,
        attempts: emailOutbox.attempts,
      })
      .from(emailOutbox)
      .where(and(...conditions))
      .orderBy(asc(emailOutbox.nextAttemptAt), asc(emailOutbox.id))
      .limit(opts.batch)
      .for('update', { skipLocked: true });
    const spent = due.filter((row) => row.attempts >= MAX_ATTEMPTS);
    const live = due.filter((row) => row.attempts < MAX_ATTEMPTS);
    if (spent.length > 0) {
      await tx
        .update(emailOutbox)
        .set({ status: 'failed', lastErrorCode: 'attempts_exhausted' })
        .where(
          inArray(
            emailOutbox.id,
            spent.map((row) => row.id),
          ),
        );
    }
    if (live.length > 0) {
      await tx
        .update(emailOutbox)
        .set({
          attempts: sql`${emailOutbox.attempts} + 1`,
          nextAttemptAt: minutesAfter(opts.now, LEASE_MINUTES),
        })
        .where(
          inArray(
            emailOutbox.id,
            live.map((row) => row.id),
          ),
        );
    }
    return {
      claimed: live.map((row) => ({ ...row, attempts: row.attempts + 1 })),
      exhausted: spent.length,
    };
  });
}

// The three marks below name the claim they belong to (`attempts` is counted at claim): a dispatcher whose lease ran out
// finds the row claimed again, with one more attempt, and its late mark matches nothing instead of overwriting the newer one.
const ownClaim = (row: Pick<Claimed, 'id' | 'attempts'>) =>
  and(
    eq(emailOutbox.id, row.id),
    eq(emailOutbox.status, 'pending'),
    eq(emailOutbox.attempts, row.attempts),
  );

/** The row went out. */
export async function markSent(
  orm: Orm,
  row: Pick<Claimed, 'id' | 'attempts'>,
  now: Date,
): Promise<void> {
  await orm
    .update(emailOutbox)
    .set({ status: 'sent', sentAt: now, lastErrorCode: null })
    .where(ownClaim(row));
}

/** The row will not be sent (nobody to send to, nothing the person may see): final, with a short code. */
export async function markFailed(
  orm: Orm,
  row: Pick<Claimed, 'id' | 'attempts'>,
  code: string,
): Promise<void> {
  await orm.update(emailOutbox).set({ status: 'failed', lastErrorCode: code }).where(ownClaim(row));
}

/**
 * A send failed: wait by the backoff and try again, or give up for good after the last attempt. `code` is the error code
 * of the mail library, never its message (a message can echo an address).
 */
export async function markRetry(
  orm: Orm,
  row: Pick<Claimed, 'id' | 'attempts'>,
  code: string,
  now: Date,
): Promise<'retried' | 'failed'> {
  if (row.attempts >= MAX_ATTEMPTS) {
    await markFailed(orm, row, code);
    return 'failed';
  }
  const wait = BACKOFF_MINUTES[Math.min(row.attempts, BACKOFF_MINUTES.length) - 1] ?? 1;
  await orm
    .update(emailOutbox)
    .set({ nextAttemptAt: minutesAfter(now, wait), lastErrorCode: code })
    .where(ownClaim(row));
  return 'retried';
}
