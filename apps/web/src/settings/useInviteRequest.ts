import { useEffect, useRef, useState } from 'react';
import { navigate, useLocation } from '../navigation.ts';
import { readInvite } from './invite-link.ts';

export type InviteRequest = { email: string; teamIds: string[]; seq: number };

/**
 * An invite asked for through the address of the page (`/settings/members?invite=<member id>&teams=…`): the people an import
 * brought in who have not joined link here. The member's address comes from the admin list (`emails`, null while it loads), never
 * from the address of the page. Teams are matched by key among the ones the person sees; the address of the page is cleared at
 * once, so a reload does not open the form again. Nothing is asked until the teams and the addresses are known.
 */
export function useInviteRequest(
  teams: readonly { id: string; key: string }[],
  teamsReady: boolean,
  emails: ReadonlyMap<string, string> | null,
): InviteRequest | null {
  const { search } = useLocation();
  const [request, setRequest] = useState<InviteRequest | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    if (!teamsReady || emails === null) return;
    const asked = readInvite(search);
    if (!asked) return;
    const email = emails.get(asked.memberId);
    if (email) {
      seq.current += 1;
      setRequest({
        email,
        teamIds: teams.filter((team) => asked.teamKeys.includes(team.key)).map((team) => team.id),
        seq: seq.current,
      });
    }
    navigate(window.location.pathname, { replace: true });
  }, [search, teams, teamsReady, emails]);
  return request;
}
