// Who is in a team here, and who sees it. Pure.
//
// D-9: the import never gives anybody a place in a private team unless they are active here and matched by a
// reference or by their own address. A public team takes every person the source lists in it (the invite of a
// deactivated person replaces the rows anyway). A person the import cannot put in a private team yet is listed as "to
// add": a later run, or a member of the team, adds them once they have joined.
import type { MemberRole } from '@torch/shared/db/schema';
import type { HereMember, PersonPlan } from './people.ts';
import type { TeamInfo } from './types.ts';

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

export type Exposure = {
  teamExternalId: string;
  /** Who will see the team here (people who can sign in), by member id. */
  sees: string[];
  /** The ones who will see it here and do not see it in the source. */
  extra: { memberId: string; name: string; why: 'no_linear_account' | 'cannot_see_it_there' }[];
  /** People of the team in the source the import cannot put in yet (a private team), by their id in the source. */
  pending: string[];
};

/**
 * For each team, who will see it here that does not see it in the source. Only people who can sign in count: a
 * deactivated person, a person the import makes new and a service account see nothing until they come back.
 */
export function computeExposure(
  teams: readonly TeamInfo[],
  people: ReadonlyMap<string, PersonPlan>,
  hereMembers: readonly HereMember[],
): Exposure[] {
  const active = new Map<string, HereMember>();
  for (const m of hereMembers)
    if (m.kind === 'person' && m.deactivatedAt === null) active.set(m.id, m);
  const known = new Set<string>();
  for (const p of people.values()) if (p.how !== 'service') known.add(p.memberId);
  return teams.map((team) => {
    const sees = [...team.viewers].filter((id) => active.has(id)).sort();
    const extra = sees
      .filter((id) => !team.linearSees.has(id))
      .map((id) => ({
        memberId: id,
        name: (active.get(id) as HereMember).name,
        why: known.has(id) ? ('cannot_see_it_there' as const) : ('no_linear_account' as const),
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { teamExternalId: team.externalId, sees, extra, pending: [...team.pending].sort() };
  });
}
