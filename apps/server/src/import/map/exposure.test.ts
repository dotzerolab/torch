import { describe, expect, it } from 'vitest';
import { computeExposure } from './exposure.ts';
import type { HereMember, PersonPlan } from './people.ts';
import type { TeamInfo } from './types.ts';

const here = (id: string, over: Partial<HereMember> = {}): HereMember => ({
  id,
  email: `${id}@example.test`,
  name: `Name ${id}`,
  handle: id,
  role: 'member',
  kind: 'person',
  deactivatedAt: null,
  activatedAt: new Date('2025-01-01'),
  ...over,
});

const plan = (memberId: string, over: Partial<PersonPlan> = {}): PersonPlan => ({
  memberId,
  how: 'email',
  active: true,
  role: 'member',
  handle: memberId,
  name: `Name ${memberId}`,
  email: `${memberId}@example.test`,
  mayJoinPrivate: true,
  ...over,
});

const team = (over: Partial<TeamInfo> = {}): TeamInfo => ({
  externalId: 't1',
  id: 'T1',
  key: 'ENG',
  name: 'Engineering',
  private: false,
  effectivePrivate: false,
  timezone: 'UTC',
  blocked: false,
  blockers: [],
  members: [],
  pending: [],
  viewers: new Set(),
  linearSees: new Set(),
  ...over,
});

describe('computeExposure', () => {
  it('lists who will see a team here and does not see it there', () => {
    // Here: an owner who is also in the source, a member with no account there, a guest there who is a member here.
    const members = [here('owner', { role: 'owner' }), here('nobody'), here('guesty')];
    const people = new Map([
      ['u-owner', plan('owner', { role: 'owner' })],
      ['u-guest', plan('guesty', { role: 'member' })],
    ]);
    const result = computeExposure(
      [
        team({
          viewers: new Set(['owner', 'nobody', 'guesty']),
          linearSees: new Set(['owner']),
        }),
      ],
      people,
      members,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.teamExternalId).toBe('t1');
    expect(result[0]?.sees).toEqual(['guesty', 'nobody', 'owner']);
    expect(result[0]?.extra).toEqual([
      { memberId: 'guesty', name: 'Name guesty', why: 'cannot_see_it_there' },
      { memberId: 'nobody', name: 'Name nobody', why: 'no_linear_account' },
    ]);
    expect(result[0]?.pending).toEqual([]);
  });

  it('a team marked private here shows nobody extra: only its members see it', () => {
    const members = [here('owner'), here('nobody')];
    const people = new Map([['u-owner', plan('owner')]]);
    const [row] = computeExposure(
      [
        team({
          private: true,
          effectivePrivate: true,
          viewers: new Set(['owner']),
          linearSees: new Set(['owner']),
        }),
      ],
      people,
      members,
    );
    expect(row?.extra).toEqual([]);
    expect(row?.sees).toEqual(['owner']);
  });

  it('people who are deactivated, new or a service account are not counted as seeing anything', () => {
    const members = [
      here('active'),
      here('off', { deactivatedAt: new Date() }),
      here('svc', { kind: 'service', role: 'guest' }),
    ];
    const [row] = computeExposure(
      [team({ viewers: new Set(['active', 'off', 'svc', 'planned-new']), linearSees: new Set() })],
      new Map(),
      members,
    );
    expect(row?.sees).toEqual(['active']);
    expect(row?.extra.map((e) => e.memberId)).toEqual(['active']);
  });

  it('an invited person who has not joined is pending, listed by their id in the source', () => {
    const [row] = computeExposure(
      [team({ private: true, effectivePrivate: true, pending: ['u-new', 'u-other'] })],
      new Map(),
      [],
    );
    expect(row?.pending).toEqual(['u-new', 'u-other']);
  });

  it('is in the order of the teams it is given', () => {
    const rows = computeExposure(
      [team({ externalId: 'b' }), team({ externalId: 'a' })],
      new Map(),
      [],
    );
    expect(rows.map((r) => r.teamExternalId)).toEqual(['b', 'a']);
  });
});
