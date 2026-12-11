// What makes a notification: for every kind, the outbox events that can cause it, whether it shows in the app and goes by
// mail when the person has said nothing, and the function that turns one event into drafts (who gets what). The consumer
// (consume.ts) runs them; nothing else writes notifications.
//
// Three rules hold for every kind and are enforced by the consumer, not repeated here: the person who caused the change is
// never told about it, a service account or a deactivated member never gets one, and a draft names its dedupe key, so a
// second run over the same event writes nothing. `data` holds ids and short enums only (`NOTIFICATION_DATA_KEYS`): titles
// and texts are read when the list is read, so a rename or a lost permission shows through and nothing private is kept.
import { extractMentionHandles } from '@torch/shared/mentions';
import { canBeMentioned, canSeeTeam } from '@torch/shared/permissions';
import type { EventRow } from '../events/consume.ts';
import { isUuid } from '../util/uuid.ts';
import type { IssueInfo, Lookups } from './lookups.ts';

export const NOTIFICATION_KIND_IDS = [
  'handoff_received',
  'handoff_done',
  'handoff_nudged',
  'mention',
  'assigned',
  'subscribed_comment',
  'subscribed_state',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KIND_IDS)[number];

export function isNotificationKind(value: string): value is NotificationKind {
  return (NOTIFICATION_KIND_IDS as readonly string[]).includes(value);
}

export type Draft = {
  recipientId: string;
  kind: NotificationKind;
  actorId: string | null;
  issueId?: string;
  handoffId?: string;
  commentId?: string;
  dedupeKey: string;
  data: Record<string, unknown>;
};

export type KindDefinition = {
  /** The event types that make this kind. */
  events: readonly string[];
  /** What a person who has set nothing gets. */
  defaults: { inApp: boolean; email: boolean };
  build(event: EventRow, lookups: Lookups): Promise<Draft[]>;
};

/** The keys `data` may hold, per kind. A key outside the list is a bug the pinning test finds. */
export const NOTIFICATION_DATA_KEYS: Record<NotificationKind, readonly string[]> = {
  handoff_received: [],
  handoff_done: [],
  handoff_nudged: ['nudgeCount'],
  mention: ['source'],
  assigned: [],
  subscribed_comment: [],
  subscribed_state: ['stateId'],
};

// An id read from an event is checked before it reaches a query: a malformed one would abort the batch's transaction.
const isId = (value: unknown): value is string => typeof value === 'string' && isUuid(value);

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

/** `data.changes.<field>.after` of an issue event. */
const changedTo = (row: EventRow, field: string): unknown =>
  asObject(asObject(asObject(row.data).changes)[field]).after;

/** The people a text mentions who may be mentioned in the issue's team: active people who can see it. */
async function mentionedIn(text: string, issue: IssueInfo, lookups: Lookups): Promise<string[]> {
  const found: string[] = [];
  for (const handle of extractMentionHandles(text)) {
    const person = await lookups.memberByHandle(handle);
    if (person?.kind !== 'person' || person.deactivated) continue;
    if (!canBeMentioned(person.actor, issue.team)) continue;
    found.push(person.actor.memberId);
  }
  return found;
}

/** A member who can see the issue's team right now. */
async function seesTeamOf(memberId: string, issue: IssueInfo, lookups: Lookups): Promise<boolean> {
  const person = await lookups.member(memberId);
  return person !== null && canSeeTeam(person.actor, issue.team);
}

const handoffReceived: KindDefinition = {
  events: ['handoff.sent'],
  defaults: { inApp: true, email: true },
  async build(row, lookups) {
    const found = await lookups.handoff(row.subjectId);
    if (!found) return [];
    const named = asObject(row.data).recipientIds;
    const ids = Array.isArray(named) ? named.filter(isId) : [];
    // Only the people the handoff was really sent to: an id the event names that is not a recipient gets nothing.
    return ids
      .filter((id) => found.recipientIds.includes(id))
      .map((recipientId) => ({
        recipientId,
        kind: 'handoff_received' as const,
        actorId: row.actorId,
        handoffId: found.id,
        dedupeKey: `handoff:${found.id}:received`,
        data: {},
      }));
  },
};

const handoffNudged: KindDefinition = {
  events: ['handoff.nudged'],
  defaults: { inApp: true, email: true },
  async build(row, lookups) {
    const found = await lookups.handoff(row.subjectId);
    const data = asObject(row.data);
    const { recipientId, nudgeCount } = data;
    if (!found || !isId(recipientId) || typeof nudgeCount !== 'number') return [];
    if (!found.recipientIds.includes(recipientId)) return [];
    return [
      {
        recipientId,
        kind: 'handoff_nudged',
        actorId: row.actorId,
        handoffId: found.id,
        dedupeKey: `handoff:${found.id}:nudge:${nudgeCount}`,
        data: { nudgeCount },
      },
    ];
  },
};

/** The sender is told when a recipient finishes it themselves. A close the sender made is quiet (it is a different event). */
const handoffDone: KindDefinition = {
  events: ['handoff.recipient_status_changed'],
  defaults: { inApp: true, email: false },
  async build(row, lookups) {
    const data = asObject(row.data);
    if (data.to !== 'done' || !isId(data.recipientId) || row.actorId !== data.recipientId)
      return [];
    const found = await lookups.handoff(row.subjectId);
    if (!found?.recipientIds.includes(data.recipientId)) return [];
    return [
      {
        recipientId: found.senderId,
        kind: 'handoff_done',
        actorId: row.actorId,
        handoffId: found.id,
        dedupeKey: `handoff:${found.id}:done:${data.recipientId}:${row.id}`,
        data: {},
      },
    ];
  },
};

/** A mention is read from the text as it is NOW (an edit that adds a person notifies that person), once per person per text. */
const mention: KindDefinition = {
  events: ['comment.created', 'comment.edited', 'issue.created', 'issue.updated'],
  defaults: { inApp: true, email: true },
  async build(row, lookups) {
    const data = asObject(row.data);
    if (row.type === 'comment.created' || row.type === 'comment.edited') {
      const found = await lookups.comment(isId(data.commentId) ? data.commentId : row.subjectId);
      if (!found || found.deleted) return [];
      const subject = await lookups.issue(found.issueId);
      if (!subject) return [];
      const people = await mentionedIn(found.body, subject, lookups);
      return people.map((recipientId) => ({
        recipientId,
        kind: 'mention' as const,
        actorId: row.actorId,
        issueId: subject.id,
        commentId: found.id,
        dedupeKey: `comment:${found.id}:mention`,
        data: { source: 'comment' },
      }));
    }
    // The description is text, so its events never carry it: a creation, or an update that says it changed, is the cue.
    if (
      row.type === 'issue.updated' &&
      asObject(asObject(data.changes).description).changed !== true
    ) {
      return [];
    }
    const subject = await lookups.issue(row.subjectId);
    if (!subject?.description) return [];
    const people = await mentionedIn(subject.description, subject, lookups);
    return people.map((recipientId) => ({
      recipientId,
      kind: 'mention' as const,
      actorId: row.actorId,
      issueId: subject.id,
      dedupeKey: `issue:${subject.id}:description:mention`,
      data: { source: 'description' },
    }));
  },
};

/** The new assignee is told, whether the issue was assigned later or made with an assignee. */
const assigned: KindDefinition = {
  events: ['issue.assigned', 'issue.created'],
  defaults: { inApp: true, email: true },
  async build(row, lookups) {
    const to =
      row.type === 'issue.assigned'
        ? changedTo(row, 'assigneeId')
        : asObject(asObject(row.data).issue).assigneeId;
    if (!isId(to)) return [];
    const subject = await lookups.issue(row.subjectId);
    if (!subject || !(await seesTeamOf(to, subject, lookups))) return [];
    return [
      {
        recipientId: to,
        kind: 'assigned',
        actorId: row.actorId,
        issueId: subject.id,
        dedupeKey: `issue:${subject.id}:assigned:${row.id}`,
        data: {},
      },
    ];
  },
};

/** The people who follow the issue and can still see its team, except anyone who was mentioned in the comment (they get that instead). */
async function followers(issueId: string, subject: IssueInfo, lookups: Lookups): Promise<string[]> {
  const ids = await lookups.subscribers(issueId);
  const seeing: string[] = [];
  for (const id of ids) if (await seesTeamOf(id, subject, lookups)) seeing.push(id);
  return seeing;
}

const subscribedComment: KindDefinition = {
  events: ['comment.created'],
  defaults: { inApp: true, email: false },
  async build(row, lookups) {
    const data = asObject(row.data);
    const found = await lookups.comment(isId(data.commentId) ? data.commentId : row.subjectId);
    if (!found || found.deleted) return [];
    const subject = await lookups.issue(found.issueId);
    if (!subject) return [];
    const already = new Set(await mentionedIn(found.body, subject, lookups));
    return (await followers(subject.id, subject, lookups))
      .filter((id) => !already.has(id))
      .map((recipientId) => ({
        recipientId,
        kind: 'subscribed_comment' as const,
        actorId: row.actorId,
        issueId: subject.id,
        commentId: found.id,
        dedupeKey: `comment:${found.id}:subscribed`,
        data: {},
      }));
  },
};

const subscribedState: KindDefinition = {
  events: ['issue.state_changed'],
  defaults: { inApp: true, email: false },
  async build(row, lookups) {
    const subject = await lookups.issue(row.subjectId);
    if (!subject) return [];
    const stateId = changedTo(row, 'stateId');
    return (await followers(subject.id, subject, lookups)).map((recipientId) => ({
      recipientId,
      kind: 'subscribed_state' as const,
      actorId: row.actorId,
      issueId: subject.id,
      dedupeKey: `issue:${subject.id}:state:${row.id}`,
      data: isId(stateId) ? { stateId } : {},
    }));
  },
};

export const NOTIFICATION_KINDS: Record<NotificationKind, KindDefinition> = {
  handoff_received: handoffReceived,
  handoff_done: handoffDone,
  handoff_nudged: handoffNudged,
  mention,
  assigned,
  subscribed_comment: subscribedComment,
  subscribed_state: subscribedState,
};
