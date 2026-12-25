import { describe, expect, it } from 'vitest';
import { importedId } from '../ids.ts';
import { type HereMember, type LinearPerson, planPeople } from './people.ts';

const WS = '11111111-1111-4111-8111-111111111111';

const user = (id: string, over: Partial<LinearPerson> = {}): LinearPerson => ({
  id,
  name: `Person ${id}`,
  displayName: `person-${id}`,
  email: `${id}@example.test`,
  active: true,
  admin: false,
  owner: false,
  guest: false,
  app: false,
  ...over,
});

let counter = 0;
const here = (over: Partial<HereMember> = {}): HereMember => {
  counter++;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    email: `here${counter}@example.test`,
    name: `Here ${counter}`,
    handle: `here-${counter}`,
    role: 'member',
    kind: 'person',
    deactivatedAt: null,
    activatedAt: new Date('2025-01-01T00:00:00Z'),
    ...over,
  };
};

const plan = (
  input: Partial<Parameters<typeof planPeople>[0]> & { users: LinearPerson[] },
): ReturnType<typeof planPeople> =>
  planPeople({
    workspaceId: WS,
    members: [],
    refs: new Map(),
    overrides: {},
    ...input,
  });

describe('planPeople: who is who', () => {
  it('matches by reference first, whatever the address says', () => {
    const member = here({ email: 'other@example.test' });
    const byAddress = here({ email: 'a1@example.test' });
    const { people } = plan({
      users: [user('a1')],
      members: [member, byAddress],
      refs: new Map([['a1', member.id]]),
    });
    expect(people.get('a1')).toMatchObject({ memberId: member.id, how: 'ref' });
  });

  it('matches by exact address, lower case and trimmed', () => {
    const member = here({ email: 'ben@example.test' });
    const { people } = plan({
      users: [user('b1', { email: '  Ben@Example.TEST ' })],
      members: [member],
    });
    expect(people.get('b1')).toMatchObject({
      memberId: member.id,
      how: 'email',
      active: true,
      mayJoinPrivate: true,
      email: 'ben@example.test',
      name: member.name,
      handle: member.handle,
    });
  });

  it('never matches an address of a person who has not signed in; the new person gets no address clash', () => {
    const invited = here({
      email: 'ben@example.test',
      activatedAt: null,
      deactivatedAt: new Date(),
    });
    const { people } = plan({
      users: [user('b1', { email: 'ben@example.test' })],
      members: [invited],
    });
    const person = people.get('b1');
    expect(person?.how).toBe('new');
    expect(person?.memberId).toBe(importedId(WS, 'user', 'b1'));
    expect(person?.email).toBe('b1@import.invalid');
    expect(person?.active).toBe(false);
    expect(person?.mayJoinPrivate).toBe(false);
  });

  it('matches by an address typed by the admin when nothing else matched, and that never reaches a private team', () => {
    const member = here({ email: 'typed@example.test' });
    const { people } = plan({
      users: [user('c1', { email: null })],
      members: [member],
      overrides: { c1: 'Typed@example.test' },
    });
    expect(people.get('c1')).toMatchObject({
      memberId: member.id,
      how: 'override',
      active: true,
      mayJoinPrivate: false,
    });
  });

  it("an override to the starting admin's own address: matched, mayJoinPrivate false", () => {
    const admin = here({ role: 'owner', email: 'starter@example.test' });
    const { people } = plan({
      users: [user('d1', { email: 'someone.else@example.test' })],
      members: [admin],
      overrides: { d1: 'starter@example.test' },
    });
    expect(people.get('d1')).toMatchObject({
      memberId: admin.id,
      how: 'override',
      mayJoinPrivate: false,
      role: 'owner',
    });
  });

  it('an override whose address nobody has makes a new person with that address', () => {
    const { people } = plan({
      users: [user('e1', { email: null })],
      overrides: { e1: 'fresh@example.test' },
    });
    expect(people.get('e1')).toMatchObject({
      how: 'new',
      email: 'fresh@example.test',
      active: false,
      mayJoinPrivate: false,
    });
  });

  it('at the second run a person matched by a reference made through an override stays an override', () => {
    const typed = here({ email: 'typed@example.test' });
    const own = here({ email: 'f2@example.test' });
    const { people } = plan({
      users: [user('f1', { email: 'f1@example.test' }), user('f2')],
      members: [typed, own],
      refs: new Map([
        ['f1', typed.id],
        ['f2', own.id],
      ]),
      overrides: { f1: 'typed@example.test' },
    });
    // The reference was first made by an address typed by the admin: the stored address is not Linear's.
    expect(people.get('f1')).toMatchObject({ how: 'ref', active: true, mayJoinPrivate: false });
    // The stored address is Linear's own: a plain reference.
    expect(people.get('f2')).toMatchObject({ how: 'ref', active: true, mayJoinPrivate: true });
  });

  it('a person who is deactivated here, or suspended there, never joins a private team', () => {
    const off = here({ email: 'g1@example.test', deactivatedAt: new Date() });
    const live = here({ email: 'g2@example.test' });
    const { people, notes } = plan({
      users: [user('g1'), user('g2', { active: false })],
      members: [off, live],
    });
    expect(people.get('g1')).toMatchObject({ how: 'email', active: false, mayJoinPrivate: false });
    expect(people.get('g2')).toMatchObject({ how: 'email', active: false, mayJoinPrivate: false });
    expect(notes.filter((n) => n.code === 'person_suspended')).toHaveLength(1);
  });

  it('a Linear admin becomes a member, a Linear guest a guest, and an existing owner stays an owner', () => {
    const owner = here({ role: 'owner', email: 'h3@example.test' });
    const { people } = plan({
      users: [
        user('h1', { admin: true, owner: true }),
        user('h2', { guest: true }),
        user('h3', { admin: true }),
      ],
      members: [owner],
    });
    expect(people.get('h1')).toMatchObject({ how: 'new', role: 'member' });
    expect(people.get('h2')).toMatchObject({ how: 'new', role: 'guest' });
    expect(people.get('h3')).toMatchObject({ how: 'email', role: 'owner' });
  });

  it('application users become service members and are never matched', () => {
    const service = here({
      kind: 'service',
      role: 'guest',
      email: 'x@service.invalid',
      handle: 'svc-1234abcd',
    });
    const person = here({ email: 'bot@example.test' });
    const { people } = plan({
      users: [user('s1', { app: true, name: 'Sync Bridge', email: 'bot@example.test' })],
      members: [service, person],
      refs: new Map([['s1', service.id]]),
    });
    const plan1 = people.get('s1');
    expect(plan1).toMatchObject({
      how: 'service',
      active: false,
      role: 'guest',
      name: 'Sync Bridge',
      mayJoinPrivate: false,
    });
    expect(plan1?.memberId).toBe(importedId(WS, 'service_member', 's1'));
    expect(plan1?.email).toMatch(/@service\.invalid$/);
    expect(plan1?.handle).toMatch(/^svc-[0-9a-f]{8}$/);
  });

  it('a service member here is never the match of a person, by reference or by address', () => {
    const service = here({
      kind: 'service',
      role: 'guest',
      email: 'q@service.invalid',
      handle: 'svc-aaaa1111',
    });
    const { people } = plan({
      users: [user('t1', { email: 'q@service.invalid' }), user('t2')],
      members: [service],
      refs: new Map([['t2', service.id]]),
    });
    expect(people.get('t1')?.how).toBe('new');
    expect(people.get('t2')?.how).toBe('new');
  });

  it('two Linear users on one address are a blocker, and only one of them can take it', () => {
    const member = here({ email: 'twin@example.test' });
    const { people, notes } = plan({
      users: [
        user('u2', { email: 'twin@example.test' }),
        user('u1', { email: 'Twin@example.test' }),
      ],
      members: [member],
    });
    const twice = notes.filter((n) => n.code === 'email_twice');
    expect(twice.length).toBeGreaterThan(0);
    expect(twice.every((n) => n.severity === 'blocker' && n.kind === 'user')).toBe(true);
    // In order of Linear id, the first takes the member.
    expect(people.get('u1')).toMatchObject({ memberId: member.id, how: 'email' });
    expect(people.get('u2')?.how).toBe('new');
    expect(people.get('u2')?.email).toBe('u2@import.invalid');
  });

  it('an address that already belongs to a member linked to another Linear person is a blocker too', () => {
    const member = here({ email: 'shared@example.test' });
    const { people, notes } = plan({
      users: [
        user('v1', { email: 'v1@example.test' }),
        user('v2', { email: 'shared@example.test' }),
      ],
      members: [member],
      refs: new Map([['v1', member.id]]),
    });
    expect(people.get('v1')?.how).toBe('ref');
    expect(people.get('v2')?.how).toBe('new');
    expect(notes.some((n) => n.code === 'email_twice')).toBe(true);
  });

  it('an unusable address becomes <linear id>@import.invalid', () => {
    const { people } = plan({
      users: [
        user('w1', { email: null }),
        user('w2', { email: 'not an address' }),
        user('w3', { email: `${'x'.repeat(250)}@example.test` }),
        user('W4', { email: '' }),
      ],
    });
    expect(people.get('w1')?.email).toBe('w1@import.invalid');
    expect(people.get('w2')?.email).toBe('w2@import.invalid');
    expect(people.get('w3')?.email).toBe('w3@import.invalid');
    expect(people.get('W4')?.email).toBe('w4@import.invalid');
  });

  it('a new person gets a handle from the display name, made free in order of Linear id', () => {
    const taken = here({ handle: 'ada' });
    const { people } = plan({
      users: [
        user('z3', { displayName: 'Ada', name: 'Ada Three' }),
        user('z1', { displayName: 'Ada', name: 'Ada One' }),
        user('z2', { displayName: 'Ada', name: 'Ada Two' }),
        user('z4', { displayName: 'J. Ünal (ops)', name: 'Jaspar' }),
      ],
      members: [taken],
    });
    expect(people.get('z1')?.handle).toBe('ada-2');
    expect(people.get('z2')?.handle).toBe('ada-3');
    expect(people.get('z3')?.handle).toBe('ada-4');
    expect(people.get('z4')?.handle).toBe('j-unal-ops');
  });

  it('the same input gives the same handles whatever the order of the users', () => {
    const users = ['k1', 'k2', 'k3', 'k4'].map((id) => user(id, { displayName: 'Sam' }));
    const first = plan({ users });
    const second = plan({ users: [...users].reverse() });
    for (const u of users) expect(second.people.get(u.id)).toEqual(first.people.get(u.id));
  });

  it('keeps the name, handle and address of a matched member as they are', () => {
    const member = here({ name: 'Renamed Here', handle: 'renamed', email: 'm1@example.test' });
    const { people } = plan({
      users: [user('m1', { name: 'Old Name', displayName: 'old' })],
      members: [member],
    });
    expect(people.get('m1')).toMatchObject({
      name: 'Renamed Here',
      handle: 'renamed',
      email: 'm1@example.test',
    });
  });

  it('keeps a hostile name clean: control and bidirectional characters go', () => {
    const { people } = plan({
      users: [user('n1', { name: 'Mal\u202Eory\u0000 \u0007Ross', displayName: 'mal' })],
    });
    expect(people.get('n1')?.name).toBe('Malory Ross');
  });

  it('gives content with no author one deactivated service member named Linear', () => {
    const { fallback } = plan({ users: [] });
    expect(fallback).toMatchObject({
      how: 'service',
      active: false,
      name: 'Linear',
      role: 'guest',
    });
    expect(fallback.memberId).toBe(importedId(WS, 'service_member', 'linear:author'));
    expect(fallback.handle).toMatch(/^svc-[0-9a-f]{8}$/);
  });
});
