// The address that opens the invite form of the members page already filled in: the import screen builds it for a person who has
// not joined yet, the members page reads it. It carries an address and team keys, nothing secret.

const PATH = '/settings/members';
const MAX_KEYS = 100;

export function inviteAddress(email: string, teamKeys: readonly string[]): string {
  const query = new URLSearchParams({ invite: email });
  if (teamKeys.length > 0) query.set('teams', teamKeys.join(','));
  return `${PATH}?${query.toString()}`;
}

/** What the address asks for, or null when it asks for nothing. The keys are matched against the teams the person sees later. */
export function readInvite(search: string): { email: string; teamKeys: string[] } | null {
  const query = new URLSearchParams(search);
  const email = query.get('invite')?.trim();
  if (!email || email.length > 254) return null;
  const keys = (query.get('teams') ?? '').split(',').filter(Boolean).slice(0, MAX_KEYS);
  return { email, teamKeys: keys };
}
