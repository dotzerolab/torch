// The period report (spec §7): what was sent, finished and left open in a week or a range, per person and per project,
// and the open handoffs worth a look. Numbers and titles only: no body, no message, no file name, so a non-party member
// can read it exactly as they can read the team load. A guest gets 403. The range is the caller's week (or days, or
// dates) in the caller's own time zone.
//
// What is counted where (a handoff is counted once, in the period it was released; a finish in the period its `done_at`
// falls in, whenever the handoff was sent):
//   sent                the handoffs released in the period and not canceled since;
//   recipientsReached   their recipient rows;
//   done                recipient rows whose `done_at` is in the period (a close by the sender is a done);
//   closedBySender      those of them the sender closed;
//   open                recipient rows of the handoffs sent in the period that are not done now;
//   canceled            the handoffs canceled in the period.
// "To look at" is a picture of now, not of the period: every open handoff that is old, nudged or stuck.

import { handoff, handoffRecipient, member } from '@torch/shared/db/schema';
import { ATTENTION } from '@torch/shared/handoff';
import { type PeriodSpec, resolvePeriod } from '@torch/shared/handoff-period';
import { canSeeTeamLoad } from '@torch/shared/permissions';
import { and, eq, gte, isNotNull, isNull, lt, ne } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Orm } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import type { PersonRef } from './dto.ts';
import { type HandoffResult, refuse } from './errors.ts';

const DAY_MS = 86_400_000;
/** The lists of the report show at most this many rows; the totals always count everything. */
export const REPORT_LIST_LIMIT = 200;

export type ReportRow = {
  handoffId: string;
  number: number;
  title: string;
  project: string | null;
  sender: PersonRef;
  recipients: PersonRef[];
  /** When it was released (sent) or finished (closed). */
  at: string;
  /** Only on a closed row: the sender closed it. */
  closedBySender?: boolean;
};

export type AttentionReason = 'old' | 'nudged' | 'stuck';

export type HandoffReport = {
  /** `until` is where the range ends, not included. */
  period: { from: string; until: string };
  totals: {
    sent: number;
    recipientsReached: number;
    done: number;
    closedBySender: number;
    open: number;
    canceled: number;
  };
  perPerson: { person: PersonRef; received: number; done: number; open: number }[];
  perProject: { project: string | null; sent: number; done: number; open: number }[];
  toLookAt: {
    handoffId: string;
    number: number;
    title: string;
    reason: AttentionReason;
    recipient: PersonRef;
  }[];
  closed: ReportRow[];
  sent: ReportRow[];
};

type Line = {
  handoffId: string;
  number: number;
  title: string;
  project: string | null;
  releasedAt: Date;
  sender: PersonRef;
  recipient: PersonRef;
  status: string;
  statusChangedAt: Date;
  doneAt: Date | null;
  closedBySenderAt: Date | null;
  nudgeCount: number;
};

/** One line per recipient row of a released, not canceled handoff, narrowed by `where`. */
async function lines(orm: Orm, actor: ClientActor, where: ReturnType<typeof and>): Promise<Line[]> {
  const sender = alias(member, 'sender');
  const recipient = alias(member, 'recipient');
  const rows = await orm
    .select({
      handoffId: handoff.id,
      number: handoff.number,
      title: handoff.title,
      project: handoff.project,
      releasedAt: handoff.releasedAt,
      senderId: handoff.senderId,
      senderName: sender.name,
      senderHandle: sender.handle,
      recipientId: handoffRecipient.memberId,
      recipientName: recipient.name,
      recipientHandle: recipient.handle,
      status: handoffRecipient.status,
      statusChangedAt: handoffRecipient.statusChangedAt,
      doneAt: handoffRecipient.doneAt,
      closedBySenderAt: handoffRecipient.closedBySenderAt,
      nudgeCount: handoffRecipient.nudgeCount,
    })
    .from(handoffRecipient)
    .innerJoin(
      handoff,
      and(
        eq(handoff.workspaceId, handoffRecipient.workspaceId),
        eq(handoff.id, handoffRecipient.handoffId),
      ),
    )
    .innerJoin(
      sender,
      and(eq(sender.workspaceId, handoff.workspaceId), eq(sender.id, handoff.senderId)),
    )
    .innerJoin(
      recipient,
      and(
        eq(recipient.workspaceId, handoffRecipient.workspaceId),
        eq(recipient.id, handoffRecipient.memberId),
      ),
    )
    .where(
      and(
        eq(handoff.workspaceId, actor.workspaceId),
        isNotNull(handoff.releasedAt),
        isNull(handoff.canceledAt),
        where,
      ),
    );
  return rows.map((row) => ({
    handoffId: row.handoffId,
    number: row.number,
    title: row.title,
    project: row.project,
    releasedAt: row.releasedAt as Date,
    sender: { id: row.senderId, name: row.senderName, handle: row.senderHandle },
    recipient: { id: row.recipientId, name: row.recipientName, handle: row.recipientHandle },
    status: row.status,
    statusChangedAt: row.statusChangedAt,
    doneAt: row.doneAt,
    closedBySenderAt: row.closedBySenderAt,
    nudgeCount: row.nudgeCount,
  }));
}

const byNewest = (a: { at: string }, b: { at: string }) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);

const RANK: Record<AttentionReason, number> = { nudged: 0, stuck: 1, old: 2 };

/** The strongest reason this open row is worth a look, or null: nudged, then stuck, then old. */
function reasonOf(line: Line, now: Date): AttentionReason | null {
  if (line.nudgeCount >= ATTENTION.nudges) return 'nudged';
  if (
    line.status === 'working' &&
    now.getTime() - line.statusChangedAt.getTime() >= ATTENTION.stuckDays * DAY_MS
  ) {
    return 'stuck';
  }
  if (now.getTime() - line.releasedAt.getTime() >= ATTENTION.oldDays * DAY_MS) return 'old';
  return null;
}

export async function getReport(
  orm: Orm,
  actor: ClientActor,
  spec: PeriodSpec,
  opts: { now?: Date } = {},
): Promise<HandoffResult<HandoffReport>> {
  if (!canSeeTeamLoad(actor)) return refuse('forbidden', 403);
  const now = opts.now ?? new Date();
  const [self] = await orm
    .select({ timezone: member.timezone })
    .from(member)
    .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, actor.memberId)));
  const range = resolvePeriod(spec, now, self?.timezone ?? 'UTC');
  if ('error' in range) {
    return refuse('invalid_input', 400, {
      message:
        'The range is not valid: use a period, 1 to 366 days, or from and until dates up to 366 days apart.',
    });
  }
  const { from, until } = range;

  const sent = await lines(
    orm,
    actor,
    and(gte(handoff.releasedAt, from), lt(handoff.releasedAt, until)),
  );
  const finished = await lines(
    orm,
    actor,
    and(
      eq(handoffRecipient.status, 'done'),
      gte(handoffRecipient.doneAt, from),
      lt(handoffRecipient.doneAt, until),
    ),
  );
  const open = await lines(orm, actor, ne(handoffRecipient.status, 'done'));
  const canceled = await orm
    .select({ id: handoff.id })
    .from(handoff)
    .where(
      and(
        eq(handoff.workspaceId, actor.workspaceId),
        isNotNull(handoff.releasedAt),
        gte(handoff.canceledAt, from),
        lt(handoff.canceledAt, until),
      ),
    );

  const isOpen = (line: Line) => line.status !== 'done';
  const person = new Map<
    string,
    { person: PersonRef; received: number; done: number; open: number }
  >();
  const entryOf = (ref: PersonRef) => {
    const found = person.get(ref.id) ?? { person: ref, received: 0, done: 0, open: 0 };
    person.set(ref.id, found);
    return found;
  };
  const project = new Map<
    string | null,
    { project: string | null; handoffs: Set<string>; done: number; open: number }
  >();
  const projectOf = (name: string | null) => {
    const found = project.get(name) ?? {
      project: name,
      handoffs: new Set<string>(),
      done: 0,
      open: 0,
    };
    project.set(name, found);
    return found;
  };
  for (const line of sent) {
    const entry = entryOf(line.recipient);
    entry.received += 1;
    if (isOpen(line)) entry.open += 1;
    const group = projectOf(line.project);
    group.handoffs.add(line.handoffId);
    if (isOpen(line)) group.open += 1;
  }
  for (const line of finished) {
    entryOf(line.recipient).done += 1;
    projectOf(line.project).done += 1;
  }

  const sentRows = new Map<string, ReportRow>();
  for (const line of sent) {
    const row = sentRows.get(line.handoffId) ?? {
      handoffId: line.handoffId,
      number: line.number,
      title: line.title,
      project: line.project,
      sender: line.sender,
      recipients: [],
      at: line.releasedAt.toISOString(),
    };
    row.recipients.push(line.recipient);
    sentRows.set(line.handoffId, row);
  }

  const toLookAt = open
    .map((line) => ({ line, reason: reasonOf(line, now) }))
    .filter((item): item is { line: Line; reason: AttentionReason } => item.reason !== null)
    .sort(
      (a, b) =>
        RANK[a.reason] - RANK[b.reason] ||
        a.line.releasedAt.getTime() - b.line.releasedAt.getTime() ||
        a.line.handoffId.localeCompare(b.line.handoffId),
    )
    .slice(0, REPORT_LIST_LIMIT)
    .map(({ line, reason }) => ({
      handoffId: line.handoffId,
      number: line.number,
      title: line.title,
      reason,
      recipient: line.recipient,
    }));

  return {
    ok: true,
    value: {
      period: { from: from.toISOString(), until: until.toISOString() },
      totals: {
        sent: sentRows.size,
        recipientsReached: sent.length,
        done: finished.length,
        closedBySender: finished.filter((line) => line.closedBySenderAt !== null).length,
        open: sent.filter(isOpen).length,
        canceled: canceled.length,
      },
      perPerson: [...person.values()].sort(
        (a, b) =>
          a.person.name.localeCompare(b.person.name) || a.person.id.localeCompare(b.person.id),
      ),
      perProject: [...project.values()]
        .map(({ project: name, handoffs, done, open: openRows }) => ({
          project: name,
          sent: handoffs.size,
          done,
          open: openRows,
        }))
        .sort((a, b) =>
          a.project === b.project
            ? 0
            : a.project === null
              ? 1
              : b.project === null
                ? -1
                : a.project.localeCompare(b.project),
        ),
      toLookAt,
      closed: finished
        .map((line) => ({
          handoffId: line.handoffId,
          number: line.number,
          title: line.title,
          project: line.project,
          sender: line.sender,
          recipients: [line.recipient],
          at: (line.doneAt as Date).toISOString(),
          closedBySender: line.closedBySenderAt !== null,
        }))
        .sort(byNewest)
        .slice(0, REPORT_LIST_LIMIT),
      sent: [...sentRows.values()].sort(byNewest).slice(0, REPORT_LIST_LIMIT),
    },
  };
}
