// Who can receive a handoff and who has what (spec §6, §7): the team list and the team load. Both are about people, not
// about handoff content: the load shows the title of an open handoff to any non-guest member (spec §6 as written, pinned
// by a test) and never its body or its message. A guest has no team load; on the team list they see only the people
// they can see (`canSeeMember`), never a failure.
import {
  handoff,
  handoffRecipient,
  loginToken,
  member,
  session,
  teamMember,
} from '@torch/shared/db/schema';
import { canSeeMember, canSeeTeamLoad } from '@torch/shared/permissions';
import { and, asc, eq, exists, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import type { PersonRef } from './dto.ts';
import { type HandoffResult, refuse } from './errors.ts';

export type TeamPerson = PersonRef & { activated: boolean };

export type OpenHandoff = {
  handoffId: string;
  number: number;
  title: string;
  sender: PersonRef;
  createdAt: string;
  status: 'new' | 'downloaded' | 'working';
};

export type TeamLoadPerson = PersonRef & { open: OpenHandoff[] };

const OPEN_STATUSES = ['new', 'downloaded', 'working'] as const;

/**
 * The active people of the actor's workspace the actor can see, as `PersonRef`s with the one extra fact the list is for:
 * `activated`, whether the person has signed in at least once (a session of theirs exists, or one of their sign-in links
 * was used). Service accounts and deactivated people are not people to send to, so they are not listed. Name order.
 */
async function visiblePeople(
  orm: Orm,
  actor: ClientActor,
): Promise<(PersonRef & { activated: boolean })[]> {
  const rows = await orm
    .select({
      id: member.id,
      name: member.name,
      handle: member.handle,
      activated: sql<boolean>`(${exists(
        orm
          .select({ one: session.id })
          .from(session)
          .where(and(eq(session.workspaceId, member.workspaceId), eq(session.memberId, member.id))),
      )} or ${exists(
        orm
          .select({ one: loginToken.id })
          .from(loginToken)
          .where(
            and(
              eq(loginToken.workspaceId, member.workspaceId),
              eq(loginToken.memberId, member.id),
              isNotNull(loginToken.usedAt),
            ),
          ),
      )})`.mapWith(Boolean),
    })
    .from(member)
    .where(
      and(
        eq(member.workspaceId, actor.workspaceId),
        eq(member.kind, 'person'),
        isNull(member.deactivatedAt),
      ),
    )
    .orderBy(asc(member.name), asc(member.id));
  if (actor.role !== 'guest') return rows;

  const memberships = await orm
    .select({ memberId: teamMember.memberId, teamId: teamMember.teamId })
    .from(teamMember)
    .where(
      and(
        eq(teamMember.workspaceId, actor.workspaceId),
        inArray(
          teamMember.memberId,
          rows.map((row) => row.id),
        ),
      ),
    );
  const teamsOf = new Map<string, Set<string>>();
  for (const row of memberships) {
    const set = teamsOf.get(row.memberId) ?? new Set<string>();
    set.add(row.teamId);
    teamsOf.set(row.memberId, set);
  }
  return rows.filter((row) =>
    canSeeMember(actor, {
      id: row.id,
      workspaceId: actor.workspaceId,
      teamIds: teamsOf.get(row.id) ?? new Set(),
    }),
  );
}

/** The team list: who can receive a handoff and who has signed in. A guest gets the people they can see. */
export async function listTeamPeople(
  orm: Orm,
  actor: ClientActor,
): Promise<HandoffResult<{ people: TeamPerson[] }>> {
  const people = await visiblePeople(orm, actor);
  return {
    ok: true,
    value: {
      people: people.map(({ id, handle, name, activated }) => ({ id, handle, name, activated })),
    },
  };
}

/**
 * The team load: for each person, the released, not canceled handoffs they have not finished (status new, downloaded or
 * working; a close by the sender leaves status `done`, so it is not open). A person with none is listed with an empty
 * list: that is who is free. Titles only, oldest first: never a body, a message or a file name. A guest gets 403.
 */
export async function getTeamLoad(
  orm: Orm,
  actor: ClientActor,
): Promise<HandoffResult<{ people: TeamLoadPerson[] }>> {
  if (!canSeeTeamLoad(actor)) return refuse('forbidden', 403);
  const people = await visiblePeople(orm, actor);
  const ids = people.map((person) => person.id);
  const rows = ids.length
    ? await orm
        .select({
          recipientId: handoffRecipient.memberId,
          status: handoffRecipient.status,
          handoffId: handoff.id,
          number: handoff.number,
          title: handoff.title,
          createdAt: handoff.createdAt,
          senderId: handoff.senderId,
          senderName: member.name,
          senderHandle: member.handle,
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
          member,
          and(eq(member.workspaceId, handoff.workspaceId), eq(member.id, handoff.senderId)),
        )
        .where(
          and(
            eq(handoffRecipient.workspaceId, actor.workspaceId),
            inArray(handoffRecipient.memberId, ids),
            inArray(handoffRecipient.status, [...OPEN_STATUSES]),
            isNotNull(handoff.releasedAt),
            isNull(handoff.canceledAt),
          ),
        )
        .orderBy(asc(handoff.createdAt), asc(handoff.id))
    : [];
  const openOf = new Map<string, OpenHandoff[]>();
  for (const row of rows) {
    const list = openOf.get(row.recipientId) ?? [];
    list.push({
      handoffId: row.handoffId,
      number: row.number,
      title: row.title,
      sender: { id: row.senderId, name: row.senderName, handle: row.senderHandle },
      createdAt: row.createdAt.toISOString(),
      status: row.status as OpenHandoff['status'],
    });
    openOf.set(row.recipientId, list);
  }
  return {
    ok: true,
    value: {
      people: people.map(({ id, handle, name }) => ({
        id,
        handle,
        name,
        open: openOf.get(id) ?? [],
      })),
    },
  };
}
