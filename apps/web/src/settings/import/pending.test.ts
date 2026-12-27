import { describe, expect, it } from 'vitest';
import {
  NO_PENDING,
  pendingCount,
  withAddress,
  withoutAddress,
  withPrivateTeam,
} from './pending.ts';

describe('the changes waiting for a new check', () => {
  it('counts addresses and teams together', () => {
    expect(pendingCount(NO_PENDING)).toBe(0);
    let p = withAddress(NO_PENDING, 'u1', 'a@example.test');
    p = withAddress(p, 'u2', 'b@example.test');
    p = withPrivateTeam(p, 't1', true);
    expect(pendingCount(p)).toBe(3);
  });

  it('typing a second address for the same person replaces the first', () => {
    const p = withAddress(withAddress(NO_PENDING, 'u1', 'a@example.test'), 'u1', 'c@example.test');
    expect(p.addresses).toEqual({ u1: 'c@example.test' });
  });

  it('takes an address back, and a team back, and counts each once', () => {
    let p = withPrivateTeam(withPrivateTeam(NO_PENDING, 't1', true), 't1', true);
    expect(p.privateTeams).toEqual(['t1']);
    p = withPrivateTeam(p, 't1', false);
    expect(p.privateTeams).toEqual([]);
    p = withoutAddress(withAddress(NO_PENDING, 'u1', 'a@example.test'), 'u1');
    expect(pendingCount(p)).toBe(0);
  });

  it('never changes the value it was given', () => {
    const before = withAddress(NO_PENDING, 'u1', 'a@example.test');
    withoutAddress(before, 'u1');
    withPrivateTeam(before, 't', true);
    expect(before).toEqual({ addresses: { u1: 'a@example.test' }, privateTeams: [] });
    expect(NO_PENDING).toEqual({ addresses: {}, privateTeams: [] });
  });
});
