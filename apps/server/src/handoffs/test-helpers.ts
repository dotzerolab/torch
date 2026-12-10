// Builders shared by the handoff tests: a fixed clock, a send with sensible defaults, and a success-or-fail unwrap.
import { type HandoffStatus, handoff, handoffRecipient, member } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import type { WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import type { HandoffDto } from './dto.ts';
import { sendHandoff } from './send.ts';

export const T0 = new Date('2026-12-01T10:00:00.000Z');
export const at = (seconds: number, from: Date = T0) => new Date(from.getTime() + seconds * 1000);
export const clock = (date: Date) => () => date;

/** The success of a call, or a test failure that names the refusal. */
export function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

let counter = 0;
export const nextKey = () => `key-${Date.now()}-${++counter}`;

export type Parties = { db: Db; f: WorkspaceFixture };

/** Send `from` -> `to` with a default title, at `now`; returns the handoff as the sender sees it. */
export async function send(
  { db, f }: Parties,
  from: Who,
  to: Who[],
  over: { title?: string; body?: string; now?: Date; extra?: Record<string, unknown> } = {},
): Promise<HandoffDto> {
  const actor = await actorOf(db, f, from);
  const result = await sendHandoff(
    db.orm,
    actor,
    {
      title: over.title ?? 'Please review the release notes',
      body: over.body ?? 'The **draft** is in the shared folder.',
      recipientIds: to.map((who) => f.members[who].id),
      ...over.extra,
    },
    { idempotencyKey: nextKey(), now: clock(over.now ?? T0) },
  );
  return got(result).value;
}

export async function deactivate({ db }: Parties, memberId: string, when = T0) {
  await db.orm.update(member).set({ deactivatedAt: when }).where(eq(member.id, memberId));
}

export type { ClientActor };

/** Marks a handoff canceled directly (the cancel service arrives with the status task). */
export async function cancelRow({ db }: Parties, id: string, when = T0) {
  await db.orm.update(handoff).set({ canceledAt: when }).where(eq(handoff.id, id));
}

/** Publishes a handoff directly (the release job has its own tests). */
export async function releaseRow({ db }: Parties, id: string, when = at(60)) {
  await db.orm.update(handoff).set({ releasedAt: when }).where(eq(handoff.id, id));
}

/** Puts a recipient row in a status directly, as the status service would leave it. */
export async function setRow(
  { db }: Parties,
  handoffId: string,
  memberId: string,
  status: HandoffStatus,
  when = at(61),
) {
  await db.orm
    .update(handoffRecipient)
    .set({
      status,
      statusChangedAt: when,
      doneAt: status === 'done' ? when : null,
    })
    .where(and(eq(handoffRecipient.handoffId, handoffId), eq(handoffRecipient.memberId, memberId)));
}
