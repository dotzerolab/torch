// What the notification kinds need to know about the rows an event points to, read once per batch and kept in a map, so a
// batch of fifty events about one issue asks for it once. Everything is read in the consumer's transaction, so it is as
// the database says at the time of the batch (a mention is judged on the CURRENT text, a team on its CURRENT members).
import {
  comment,
  handoff,
  handoffRecipient,
  issue,
  issueSubscriber,
  member,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import type { Actor, Role, TeamAccess } from '@torch/shared/permissions';
import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '../db.ts';

export type MemberInfo = {
  /** The member as the permission rules see them. */
  actor: Actor;
  kind: 'person' | 'service';
  deactivated: boolean;
  handle: string;
};

export type IssueInfo = {
  id: string;
  team: TeamAccess;
  description: string | null;
  archived: boolean;
};

export type CommentInfo = {
  id: string;
  issueId: string;
  authorId: string;
  body: string;
  deleted: boolean;
};

export type HandoffInfo = { id: string; senderId: string; recipientIds: string[] };

export type Lookups = {
  member(id: string): Promise<MemberInfo | null>;
  memberByHandle(handle: string): Promise<MemberInfo | null>;
  issue(id: string): Promise<IssueInfo | null>;
  comment(id: string): Promise<CommentInfo | null>;
  subscribers(issueId: string): Promise<string[]>;
  handoff(id: string): Promise<HandoffInfo | null>;
};

export function makeLookups(tx: Tx, workspaceId: string): Lookups {
  const members = new Map<string, MemberInfo | null>();
  const handles = new Map<string, string | null>();
  const issues = new Map<string, IssueInfo | null>();
  const comments = new Map<string, CommentInfo | null>();
  const subscribers = new Map<string, string[]>();
  const handoffs = new Map<string, HandoffInfo | null>();

  async function loadMember(where: ReturnType<typeof eq>): Promise<MemberInfo | null> {
    const [row] = await tx
      .select({
        id: member.id,
        role: member.role,
        kind: member.kind,
        handle: member.handle,
        deactivatedAt: member.deactivatedAt,
      })
      .from(member)
      .where(and(eq(member.workspaceId, workspaceId), where));
    if (!row) return null;
    const teams = await tx
      .select({ teamId: teamMember.teamId })
      .from(teamMember)
      .where(and(eq(teamMember.workspaceId, workspaceId), eq(teamMember.memberId, row.id)));
    const info: MemberInfo = {
      actor: {
        workspaceId,
        memberId: row.id,
        role: row.role as Role,
        teamIds: new Set(teams.map((t) => t.teamId)),
      },
      kind: row.kind,
      deactivated: row.deactivatedAt !== null,
      handle: row.handle,
    };
    members.set(row.id, info);
    handles.set(row.handle, row.id);
    return info;
  }

  const api: Lookups = {
    async member(id) {
      if (members.has(id)) return members.get(id) ?? null;
      const found = await loadMember(eq(member.id, id));
      if (!found) members.set(id, null);
      return found;
    },
    async memberByHandle(handle) {
      const known = handles.get(handle);
      if (known !== undefined) return known === null ? null : await api.member(known);
      const found = await loadMember(eq(member.handle, handle));
      if (!found) handles.set(handle, null);
      return found;
    },
    async issue(id) {
      if (issues.has(id)) return issues.get(id) ?? null;
      const [row] = await tx
        .select({
          id: issue.id,
          teamId: issue.teamId,
          description: issue.description,
          archivedAt: issue.archivedAt,
          private: team.private,
        })
        .from(issue)
        .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
        .where(and(eq(issue.workspaceId, workspaceId), eq(issue.id, id)));
      const info = row
        ? {
            id: row.id,
            team: { id: row.teamId, workspaceId, private: row.private },
            description: row.description,
            archived: row.archivedAt !== null,
          }
        : null;
      issues.set(id, info);
      return info;
    },
    async comment(id) {
      if (comments.has(id)) return comments.get(id) ?? null;
      const [row] = await tx
        .select({
          id: comment.id,
          issueId: comment.issueId,
          authorId: comment.authorId,
          body: comment.body,
          deletedAt: comment.deletedAt,
        })
        .from(comment)
        .where(and(eq(comment.workspaceId, workspaceId), eq(comment.id, id)));
      const info = row
        ? {
            id: row.id,
            issueId: row.issueId,
            authorId: row.authorId,
            body: row.body,
            deleted: row.deletedAt !== null,
          }
        : null;
      comments.set(id, info);
      return info;
    },
    async subscribers(issueId) {
      const known = subscribers.get(issueId);
      if (known) return known;
      const rows = await tx
        .select({ memberId: issueSubscriber.memberId })
        .from(issueSubscriber)
        .where(
          and(eq(issueSubscriber.workspaceId, workspaceId), eq(issueSubscriber.issueId, issueId)),
        );
      const ids = rows.map((row) => row.memberId).sort();
      subscribers.set(issueId, ids);
      return ids;
    },
    async handoff(id) {
      if (handoffs.has(id)) return handoffs.get(id) ?? null;
      const [row] = await tx
        .select({ id: handoff.id, senderId: handoff.senderId })
        .from(handoff)
        .where(and(eq(handoff.workspaceId, workspaceId), eq(handoff.id, id)));
      let info: HandoffInfo | null = null;
      if (row) {
        const recipients = await tx
          .select({ memberId: handoffRecipient.memberId })
          .from(handoffRecipient)
          .where(
            and(
              eq(handoffRecipient.workspaceId, workspaceId),
              inArray(handoffRecipient.handoffId, [id]),
            ),
          );
        info = {
          id: row.id,
          senderId: row.senderId,
          recipientIds: recipients.map((r) => r.memberId).sort(),
        };
      }
      handoffs.set(id, info);
      return info;
    },
  };
  return api;
}
