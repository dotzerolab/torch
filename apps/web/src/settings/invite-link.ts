// The address that opens the invite form of the members page already filled in: the import screen builds it for a person who has
// not joined yet, the members page reads it. It carries the id of the member and team keys: never an email address, which would
// stay in the history of the browser and in every log that sees an address.

const PATH = '/settings/members';
const MAX_KEYS = 100;

export function inviteAddress(memberId: string, teamKeys: readonly string[]): string {
  const query = new URLSearchParams({ invite: memberId });
  if (teamKeys.length > 0) query.set('teams', teamKeys.join(','));
  return `${PATH}?${query.toString()}`;
}

/** What the address asks for, or null when it asks for nothing. The keys are matched against the teams the person sees later. */
export function readInvite(search: string): { memberId: string; teamKeys: string[] } | null {
  const query = new URLSearchParams(search);
  const memberId = query.get('invite')?.trim();
  // An id is plain: an address typed in by hand (it has an "@") asks for nothing.
  if (!memberId || memberId.length > 100 || memberId.includes('@')) return null;
  const keys = (query.get('teams') ?? '').split(',').filter(Boolean).slice(0, MAX_KEYS);
  return { memberId, teamKeys: keys };
}
