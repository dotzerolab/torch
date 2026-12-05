// Find a person by their email address, for an integrator that has an address and needs the person (to name them as
// an assignee, say). The rules, from the owner's answer on members by email:
//   - the address matches exactly (after trimming and lower-casing, which is how addresses are stored): no prefix,
//     no pattern, no "starts with";
//   - the person is an active person (never a service account) who belongs to a team the asking actor can see;
//   - the answer is `{ id, name, handle }` and never carries an email address;
//   - a person who does not exist, one outside those teams, a deactivated one and a service account all give the same
//     empty list, so the call is no way to learn who is in the workspace.
import { member, team, teamMember } from '@torch/shared/db/schema';
import { canSeeTeam } from '@torch/shared/permissions';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';

export type MemberLookupHit = { id: string; name: string; handle: string };

export function lookupMemberByEmail(
  orm: Orm,
  requested: ClientActor,
  email: string,
): Promise<{ ok: true; value: MemberLookupHit[] } | Failure> {
  const wanted = email.trim().toLowerCase();
  return orm.transaction(
    async (tx) => {
      // The actor as the database says now, so an account that lost a team stops finding the people of that team.
      const actor = await currentActor(tx, requested);
      if (!actor) return refuse('unauthenticated', 401);

      const teams = await tx
        .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
        .from(team)
        .where(eq(team.workspaceId, actor.workspaceId));
      const visible = teams
        .filter((access) => canSeeTeam(actor, access))
        .map((access) => access.id);
      if (visible.length === 0 || wanted === '') return { ok: true as const, value: [] };

      const rows = await tx
        .selectDistinct({ id: member.id, name: member.name, handle: member.handle })
        .from(member)
        .innerJoin(
          teamMember,
          and(eq(teamMember.workspaceId, member.workspaceId), eq(teamMember.memberId, member.id)),
        )
        .where(
          and(
            eq(member.workspaceId, actor.workspaceId),
            eq(member.email, wanted),
            eq(member.kind, 'person'),
            isNull(member.deactivatedAt),
            inArray(teamMember.teamId, visible),
          ),
        )
        .orderBy(asc(member.id));
      return { ok: true as const, value: rows };
    },
    { accessMode: 'read only' },
  );
}
