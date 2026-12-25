import { useEffect, useRef, useState } from 'react';
import { navigate, useLocation } from '../navigation.ts';
import { readInvite } from './invite-link.ts';

export type InviteRequest = { email: string; teamIds: string[]; seq: number };

/**
 * An invite asked for through the address of the page (`/settings/members?invite=…&teams=…`): the people an import brought in
 * who have not joined link here. Teams are matched by key among the ones the person sees; the address is cleared at once, so a
 * reload does not open the form again. Nothing is asked until the teams are known.
 */
export function useInviteRequest(
  teams: readonly { id: string; key: string }[],
  teamsReady: boolean,
): InviteRequest | null {
  const { search } = useLocation();
  const [request, setRequest] = useState<InviteRequest | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    if (!teamsReady) return;
    const asked = readInvite(search);
    if (!asked) return;
    seq.current += 1;
    setRequest({
      email: asked.email,
      teamIds: teams.filter((team) => asked.teamKeys.includes(team.key)).map((team) => team.id),
      seq: seq.current,
    });
    navigate(window.location.pathname, { replace: true });
  }, [search, teams, teamsReady]);
  return request;
}
