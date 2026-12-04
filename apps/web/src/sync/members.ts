// Who a member row of the synced `member` shape is. A service account (the identity of an external system) is a
// guest member of the teams it works in, so the shape carries it, and names resolve (an issue it created shows who made
// it), but it is never somebody to assign, follow, mention or add to a team: the server refuses all of that.
import type { SyncedMember } from './collections.ts';

/** True for a person. A row with no `kind` predates the column and was always a person. */
export const isPerson = (member: Pick<SyncedMember, 'kind'>): boolean => member.kind !== 'service';
