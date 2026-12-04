// Who can be mentioned in a team (spec section 14, P1g): the people the asker may see and the team may see. The asker's
// own view of the workspace decides the first (`canSeeMember`, so a guest is offered only people who share a team with
// them) and the person's own view of the team the second (`canBeMentioned`, the same rule as for an assignee: a person
// who could not open the team's issues is never offered). Read in one transaction, so a person removed from a team stops
// being offered on the very next request. Nothing about a mention is stored: it is plain text beside the words.
import { member, teamMember } from '@torch/shared/db/schema';
import type { MentionCandidateDto } from '@torch/shared/mentions';
import { type Actor, canBeMentioned, canSeeMember } from '@torch/shared/permissions';
import { and, eq, isNull } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { visibleTeam } from '../issues/references.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';

export type MentionResult = { ok: true; value: MentionCandidateDto[] } | Failure;

const byName = (a: MentionCandidateDto, b: MentionCandidateDto): number => {
  const left = a.name.toLowerCase();
  const right = b.name.toLowerCase();
  if (left !== right) return left < right ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/**
 * The active members of the workspace the asker may see who can see the team `teamId`, sorted by name, the asker
 * included. A team the asker cannot see (or that does not exist, or belongs to another workspace) is 404.
 */
export async function listMentionCandidates(
  orm: Orm,
  requested: ClientActor,
  teamId: string,
): Promise<MentionResult> {
  if (!isUuid(teamId)) return refuse('not_found', 404);
  return orm.transaction(
    async (tx) => {
      const asker = await currentActor(tx, requested);
      if (!asker) return refuse('unauthenticated', 401);
      const access = await visibleTeam(tx, asker, teamId);
      if (!access) return refuse('not_found', 404);

      const rows = await tx
        .select({
          id: member.id,
          name: member.name,
          handle: member.handle,
          role: member.role,
          teamId: teamMember.teamId,
        })
        .from(member)
        .leftJoin(
          teamMember,
          and(eq(teamMember.workspaceId, member.workspaceId), eq(teamMember.memberId, member.id)),
        )
        .where(
          and(
            eq(member.workspaceId, asker.workspaceId),
            eq(member.kind, 'person'),
            isNull(member.deactivatedAt),
          ),
        );

      const people = new Map<string, { dto: MentionCandidateDto; actor: Actor }>();
      for (const row of rows) {
        const known = people.get(row.id);
        if (known) {
          if (row.teamId) known.actor.teamIds = new Set([...known.actor.teamIds, row.teamId]);
          continue;
        }
        people.set(row.id, {
          dto: { id: row.id, name: row.name, handle: row.handle },
          actor: {
            workspaceId: asker.workspaceId,
            memberId: row.id,
            role: row.role,
            teamIds: new Set(row.teamId ? [row.teamId] : []),
          },
        });
      }

      const value = [...people.values()]
        .filter(
          ({ actor }) =>
            canSeeMember(asker, {
              id: actor.memberId,
              workspaceId: actor.workspaceId,
              teamIds: actor.teamIds,
            }) && canBeMentioned(actor, access),
        )
        .map(({ dto }) => dto)
        .sort(byName);
      return { ok: true as const, value };
    },
    { accessMode: 'read only' },
  );
}
