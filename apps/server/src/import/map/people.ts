// Who is who: each person of the source is matched to a member here, or planned as a new one. Pure.
//
// The order is: a reference left by an earlier run, the exact address, an address typed by the admin. A match by address
// needs a person who has signed in at least once, so nobody gets a place by owning a row that was never used. Nobody
// matched: a deactivated person, who can come back only through an invite mailed to their own address. An address typed
// by the admin never gives access to a private team (`mayJoinPrivate`), and neither does a person who is deactivated
// here or suspended there.
import type { MemberRole } from '@torch/shared/db/schema';
import type { ImportNote } from '@torch/shared/import-access';
import {
  RESERVED_HANDLE_PREFIX,
  SERVICE_EMAIL_DOMAIN,
  slugifyHandle,
} from '@torch/shared/mutations/admin';
import { z } from 'zod';
import { importedId } from '../ids.ts';
import type { LinearUser } from '../linear/types.ts';
import { cleanName, cutChars } from './text.ts';

export type LinearPerson = LinearUser;

/** A member of the workspace as the planning sees it: nothing about their work, only who they are. */
export type HereMember = {
  id: string;
  email: string;
  name: string;
  handle: string;
  role: MemberRole;
  kind: 'person' | 'service';
  deactivatedAt: Date | null;
  activatedAt: Date | null;
};

export type PersonPlan = {
  memberId: string;
  how: 'ref' | 'email' | 'override' | 'new' | 'service';
  /** Can sign in here: a matched member who is not deactivated, has signed in, and is not suspended in the source. */
  active: boolean;
  /** The role of a matched member as it is (never changed); a new person is a member, or a guest if a guest there. */
  role: MemberRole;
  handle: string;
  name: string;
  email: string;
  mayJoinPrivate: boolean;
};

export const INVALID_DOMAIN = 'import.invalid';
const MAX_NAME = 80;
/** The id under which content with no author, a bot or an outside person is kept (never a Linear id). */
export const LINEAR_AUTHOR_KEY = 'linear:author';

const emailShape = z.email();

/** Lower case, trimmed; `null` when it is not an address we can give to a member. */
export function usableEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email === '' || email.length > 254 || !emailShape.safeParse(email).success) return null;
  if (email.endsWith(`@${SERVICE_EMAIL_DOMAIN}`) || email.endsWith(`@${INVALID_DOMAIN}`))
    return null;
  return email;
}

/** An application of the source (an integration), not a person. */
const isApplication = ({ app }: LinearPerson): boolean => app === true;

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function servicePlan(memberId: string, name: string): PersonPlan {
  return {
    memberId,
    how: 'service',
    active: false,
    role: 'guest',
    handle: `${RESERVED_HANDLE_PREFIX}${memberId.replaceAll('-', '').slice(0, 8)}`,
    name,
    email: `${memberId}@${SERVICE_EMAIL_DOMAIN}`,
    mayJoinPrivate: false,
  };
}

export function planPeople(input: {
  workspaceId: string;
  users: readonly LinearPerson[];
  members: readonly HereMember[];
  /** Linear user id to the member id an earlier run (or the admin) linked it to. */
  refs: ReadonlyMap<string, string>;
  /** Linear user id to the address that person has here, typed by the admin. */
  overrides: Readonly<Record<string, string>>;
}): { people: Map<string, PersonPlan>; fallback: PersonPlan; notes: ImportNote[] } {
  const { workspaceId } = input;
  const notes: ImportNote[] = [];
  const users = [...input.users].sort((a, b) => byCodeUnits(a.id, b.id));
  const byId = new Map(input.members.map((m) => [m.id, m]));
  const byEmail = new Map<string, HereMember>();
  for (const member of input.members)
    if (member.kind === 'person') byEmail.set(member.email, member);
  const emailsTaken = new Set(input.members.map((m) => m.email));
  const handlesTaken = new Set(input.members.map((m) => m.handle));
  const claimed = new Set<string>();
  const refOwner = new Map<string, string>();
  for (const [userId, memberId] of input.refs) refOwner.set(memberId, userId);

  const noteOf = (
    user: LinearPerson,
    code: ImportNote['code'],
    severity: ImportNote['severity'],
    data: ImportNote['data'] = {},
  ): ImportNote => ({
    code,
    severity,
    kind: 'user',
    teamExternalId: null,
    identifier: cleanName(user.name) || cleanName(user.displayName) || null,
    url: null,
    data,
  });

  // Two Linear people on one address: whichever way the address got there (their own, or typed by the admin).
  const addressOf = (user: LinearPerson): string | null => {
    const typed = input.overrides[user.id];
    return usableEmail(typed) ?? usableEmail(user.email);
  };
  const perAddress = new Map<string, string[]>();
  for (const user of users) {
    if (isApplication(user)) continue;
    const address = addressOf(user);
    if (address) perAddress.set(address, [...(perAddress.get(address) ?? []), user.id]);
  }
  // In order of Linear id the first keeps the address; the others cannot take it (and the run is blocked anyway).
  const twice = new Set<string>();
  const noted = new Set<string>();
  for (const [address, ids] of perAddress) {
    if (ids.length < 2) continue;
    for (const id of ids.slice(1)) twice.add(id);
    for (const id of ids) {
      noted.add(id);
      const user = users.find((u) => u.id === id);
      if (user)
        notes.push(noteOf(user, 'email_twice', 'blocker', { email: address, users: ids.length }));
    }
  }

  const people = new Map<string, PersonPlan>();

  const matched = (
    member: HereMember,
    user: LinearPerson,
    how: 'ref' | 'email' | 'override',
    linearEmail: string | null,
  ): PersonPlan => {
    claimed.add(member.id);
    const active =
      member.deactivatedAt === null && member.activatedAt !== null && user.active !== false;
    const ownAddress =
      how === 'email' || (how === 'ref' && linearEmail !== null && member.email === linearEmail);
    return {
      memberId: member.id,
      how,
      active,
      role: member.role,
      handle: member.handle,
      name: member.name,
      email: member.email,
      mayJoinPrivate: active && ownAddress,
    };
  };

  const freeHandle = (wanted: string): string => {
    let handle = wanted;
    for (let n = 2; handlesTaken.has(handle); n++) handle = `${wanted}-${n}`;
    handlesTaken.add(handle);
    return handle;
  };

  for (const user of users) {
    if (user.active === false) notes.push(noteOf(user, 'person_suspended', 'info'));
    const name = cutChars(
      cleanName(user.name) || cleanName(user.displayName) || 'Linear user',
      MAX_NAME,
    ).text;
    if (isApplication(user)) {
      const plan = servicePlan(importedId(workspaceId, 'service_member', user.id), name);
      people.set(user.id, plan);
      continue;
    }
    const linearEmail = usableEmail(user.email);
    const derived = importedId(workspaceId, 'user', user.id);

    // 1. A reference (or the row the import itself made for this person).
    const refId = input.refs.get(user.id);
    const refMember = (refId ? byId.get(refId) : undefined) ?? byId.get(derived);
    if (refMember && refMember.kind === 'person' && !claimed.has(refMember.id)) {
      people.set(user.id, matched(refMember, user, 'ref', linearEmail));
      continue;
    }

    // 2. The exact address, of a person who has signed in.
    const wanted = twice.has(user.id) ? null : linearEmail;
    const byAddress = wanted ? byEmail.get(wanted) : undefined;
    if (byAddress && byAddress.activatedAt !== null) {
      const other = refOwner.get(byAddress.id);
      if (!claimed.has(byAddress.id) && (other === undefined || other === user.id)) {
        people.set(user.id, matched(byAddress, user, 'email', linearEmail));
        continue;
      }
      // The member is already someone else's: two Linear people on one address.
      if (!noted.has(user.id))
        notes.push(noteOf(user, 'email_twice', 'blocker', { email: wanted, users: 2 }));
    }

    // 3. An address typed by the admin.
    const typed = usableEmail(input.overrides[user.id]);
    const byTyped = typed ? byEmail.get(typed) : undefined;
    if (
      byTyped &&
      !claimed.has(byTyped.id) &&
      (refOwner.get(byTyped.id) ?? user.id) === user.id &&
      !twice.has(user.id)
    ) {
      people.set(user.id, matched(byTyped, user, 'override', linearEmail));
      continue;
    }

    // Nobody matched: a new, deactivated person. They keep their address when it is free, so an invite to it
    // brings the same row (and its history) back; otherwise a reserved one that no mail can reach.
    const candidate = typed ?? linearEmail;
    let email = `${user.id.toLowerCase()}@${INVALID_DOMAIN}`;
    if (candidate && !twice.has(user.id) && !emailsTaken.has(candidate)) email = candidate;
    emailsTaken.add(email);
    people.set(user.id, {
      memberId: derived,
      how: 'new',
      active: false,
      role: user.guest === true ? 'guest' : 'member',
      handle: freeHandle(slugifyHandle(cleanName(user.displayName) || name)),
      name,
      email,
      mayJoinPrivate: false,
    });
  }

  const fallback = servicePlan(
    importedId(workspaceId, 'service_member', LINEAR_AUTHOR_KEY),
    'Linear',
  );
  return { people, fallback, notes };
}
