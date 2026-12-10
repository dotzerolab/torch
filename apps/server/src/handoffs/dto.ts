// The handoff as the REST API returns it, built for one viewer. The viewer decides what is shown: the sender sees every
// recipient's status, nudges and reachability; a recipient sees who else received it (names only) and the full row of
// their own. The linked issue is shown only to a viewer who can see its team: otherwise `issue` is null, with no
// identifier, no title and no hint that a link exists.
import {
  type HandoffRecipientRow,
  type HandoffRow,
  type HandoffStatus,
  handoff,
  handoffRecipient,
  issue,
  member,
  team,
} from '@torch/shared/db/schema';
import { type Actor, canSeeTeam } from '@torch/shared/permissions';
import { and, eq, inArray } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';

export type PersonRef = { id: string; name: string; handle: string };

/** Status, nudges and reachability are `null` for a recipient the viewer may not read them of. */
export type RecipientDto = {
  member: PersonRef;
  status: HandoffStatus | null;
  statusChangedAt: string | null;
  closedBySender: boolean | null;
  nudgeCount: number | null;
  lastNudgedAt: string | null;
  unreachable: boolean | null;
};

export type HandoffDto = {
  id: string;
  number: number;
  title: string;
  body: string;
  message: string | null;
  project: string | null;
  sender: PersonRef;
  replyToId: string | null;
  issue: { id: string; identifier: string; title: string } | null;
  createdAt: string;
  releaseAt: string;
  releasedAt: string | null;
  canceledAt: string | null;
  recipients: RecipientDto[];
  /** Files arrive with the file task; always empty until then. */
  attachments: [];
};

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

function recipientDto(
  row: HandoffRecipientRow,
  person: PersonRef & { deactivatedAt: Date | null },
  full: boolean,
): RecipientDto {
  const ref = { id: person.id, name: person.name, handle: person.handle };
  if (!full) {
    return {
      member: ref,
      status: null,
      statusChangedAt: null,
      closedBySender: null,
      nudgeCount: null,
      lastNudgedAt: null,
      unreachable: null,
    };
  }
  return {
    member: ref,
    status: row.status,
    statusChangedAt: row.statusChangedAt.toISOString(),
    closedBySender: row.closedBySenderAt !== null,
    nudgeCount: row.nudgeCount,
    lastNudgedAt: iso(row.lastNudgedAt),
    unreachable: person.deactivatedAt !== null,
  };
}

/**
 * The DTOs of the handoffs `ids` for `viewer`, in the order of `ids`; an id that is not in the viewer's workspace is
 * skipped. It does NOT decide whether the viewer may read a handoff: every caller checks `canReadHandoff` first.
 */
export async function loadHandoffDtos(
  db: Orm | Tx,
  viewer: Actor,
  ids: readonly string[],
): Promise<HandoffDto[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select()
    .from(handoff)
    .where(and(eq(handoff.workspaceId, viewer.workspaceId), inArray(handoff.id, [...ids])));
  if (rows.length === 0) return [];
  const handoffIds = rows.map((row) => row.id);

  const recipientRows = await db
    .select({
      recipient: handoffRecipient,
      name: member.name,
      handle: member.handle,
      deactivatedAt: member.deactivatedAt,
    })
    .from(handoffRecipient)
    .innerJoin(
      member,
      and(
        eq(member.workspaceId, handoffRecipient.workspaceId),
        eq(member.id, handoffRecipient.memberId),
      ),
    )
    .where(
      and(
        eq(handoffRecipient.workspaceId, viewer.workspaceId),
        inArray(handoffRecipient.handoffId, handoffIds),
      ),
    );

  const senderIds = [...new Set(rows.map((row) => row.senderId))];
  const senders = await db
    .select({ id: member.id, name: member.name, handle: member.handle })
    .from(member)
    .where(and(eq(member.workspaceId, viewer.workspaceId), inArray(member.id, senderIds)));
  const senderById = new Map(senders.map((s) => [s.id, s]));

  const issueIds = [...new Set(rows.flatMap((row) => (row.issueId ? [row.issueId] : [])))];
  const issues = issueIds.length
    ? await db
        .select({
          id: issue.id,
          number: issue.number,
          title: issue.title,
          teamId: issue.teamId,
          teamKey: team.key,
          teamPrivate: team.private,
        })
        .from(issue)
        .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
        .where(and(eq(issue.workspaceId, viewer.workspaceId), inArray(issue.id, issueIds)))
    : [];
  const issueById = new Map(issues.map((i) => [i.id, i]));

  const toDto = (row: HandoffRow): HandoffDto => {
    const sender = senderById.get(row.senderId);
    if (!sender) throw new Error('a handoff without its sender');
    const linked = row.issueId ? issueById.get(row.issueId) : undefined;
    const visible =
      linked &&
      canSeeTeam(viewer, {
        id: linked.teamId,
        workspaceId: viewer.workspaceId,
        private: linked.teamPrivate,
      });
    const isSender = viewer.memberId === row.senderId;
    return {
      id: row.id,
      number: row.number,
      title: row.title,
      body: row.body,
      message: row.message,
      project: row.project,
      sender,
      replyToId: row.replyToId,
      issue:
        linked && visible
          ? { id: linked.id, identifier: `${linked.teamKey}-${linked.number}`, title: linked.title }
          : null,
      createdAt: row.createdAt.toISOString(),
      releaseAt: row.releaseAt.toISOString(),
      releasedAt: iso(row.releasedAt),
      canceledAt: iso(row.canceledAt),
      recipients: recipientRows
        .filter((r) => r.recipient.handoffId === row.id)
        .map((r) =>
          recipientDto(
            r.recipient,
            {
              id: r.recipient.memberId,
              name: r.name,
              handle: r.handle,
              deactivatedAt: r.deactivatedAt,
            },
            isSender || r.recipient.memberId === viewer.memberId,
          ),
        )
        .sort(
          (a, b) =>
            a.member.name.localeCompare(b.member.name) || a.member.id.localeCompare(b.member.id),
        ),
      attachments: [],
    };
  };

  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [toDto(row)] : [];
  });
}
