// What a person changed in a report that only a new check can take in: an address typed for somebody who was not matched, and a
// team made private here. A check reads the whole workspace again, so the changes are kept here and sent together, once.

export type Pending = {
  /** Source user id to the address typed for that person. */
  addresses: Record<string, string>;
  /** Teams (by id in the source) to make private here. */
  privateTeams: string[];
};

export const NO_PENDING: Pending = { addresses: {}, privateTeams: [] };

export const pendingCount = (pending: Pending): number =>
  Object.keys(pending.addresses).length + pending.privateTeams.length;

export const withAddress = (pending: Pending, externalId: string, email: string): Pending => ({
  ...pending,
  addresses: { ...pending.addresses, [externalId]: email },
});

export function withoutAddress(pending: Pending, externalId: string): Pending {
  const { [externalId]: _gone, ...rest } = pending.addresses;
  return { ...pending, addresses: rest };
}

export const withPrivateTeam = (pending: Pending, externalId: string, on: boolean): Pending => ({
  ...pending,
  privateTeams: on
    ? pending.privateTeams.includes(externalId)
      ? pending.privateTeams
      : [...pending.privateTeams, externalId]
    : pending.privateTeams.filter((id) => id !== externalId),
});
