import { describe, expect, it } from 'vitest';
import { inviteAddress, readInvite } from './invite-link.ts';

describe('the address of a prefilled invite', () => {
  it('carries the id of a member and team keys, never an email address, and is read back as they were', () => {
    const address = inviteAddress('0b6f6f6c-8a52-4c43-9b7e-3a7f7d1d9a11', ['ENG', 'OPS']);

    expect(address.startsWith('/settings/members?')).toBe(true);
    expect(address).not.toContain('@');
    expect(readInvite(address.slice(address.indexOf('?')))).toEqual({
      memberId: '0b6f6f6c-8a52-4c43-9b7e-3a7f7d1d9a11',
      teamKeys: ['ENG', 'OPS'],
    });
  });

  it('with no team it asks for the member alone', () => {
    expect(readInvite(inviteAddress('m1', []).slice('/settings/members'.length))).toEqual({
      memberId: 'm1',
      teamKeys: [],
    });
  });

  it('asks for nothing without a member, or with an absurd one', () => {
    expect(readInvite('')).toBeNull();
    expect(readInvite('?teams=ENG')).toBeNull();
    expect(readInvite(`?invite=${'a'.repeat(300)}`)).toBeNull();
  });

  it('an address typed into the old form (an email) asks for nothing', () => {
    expect(readInvite('?invite=nora%40example.test')).toBeNull();
  });
});
