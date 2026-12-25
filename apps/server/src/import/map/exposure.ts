// Who is in a team here, and who sees it. Pure.
//
// D-9: the import never gives anybody a place in a private team unless they are active here and matched by a
// reference or by their own address. A public team takes every person the source lists in it (the invite of a
// deactivated person replaces the rows anyway). A person the import cannot put in a private team yet is listed as "to
// add": a later run, or a member of the team, adds them once they have joined.
import type { MemberRole } from '@torch/shared/db/schema';
import type { PersonPlan } from './people.ts';

export type TeamMembershipInput = {
  /** Private here (the source says so, or the admin chose it). */
  private: boolean;
  /** The people the source lists in the team, by their id there. */
  linearUserIds: readonly string[];
};

export function planTeamMembership(
  team: TeamMembershipInput,
  people: ReadonlyMap<string, PersonPlan>,
): { members: string[]; pending: string[] } {
  const members = new Set<string>();
  const pending: string[] = [];
  for (const userId of [...new Set(team.linearUserIds)].sort()) {
    const person = people.get(userId);
    if (!person || person.how === 'service') continue;
    if (!team.private || person.mayJoinPrivate) members.add(person.memberId);
    else pending.push(userId);
  }
  return { members: [...members].sort(), pending };
}

/**
 * Everybody who sees a team here once the import is done: the team's members, and in a public team every person
 * who is not a guest. `roles` has every person of the workspace, new ones included.
 */
export function teamViewers(
  team: { private: boolean },
  teamMemberIds: readonly string[],
  roles: ReadonlyMap<string, MemberRole>,
): Set<string> {
  const viewers = new Set(teamMemberIds);
  if (!team.private) {
    for (const [memberId, role] of roles) if (role !== 'guest') viewers.add(memberId);
  }
  return viewers;
}
