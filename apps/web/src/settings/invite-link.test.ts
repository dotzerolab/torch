import { describe, expect, it } from 'vitest';
import { inviteAddress, readInvite } from './invite-link.ts';

describe('the address of a prefilled invite', () => {
  it('carries an address and team keys, and is read back as they were', () => {
    const address = inviteAddress('nora+x@example.test', ['ENG', 'OPS']);

    expect(address.startsWith('/settings/members?')).toBe(true);
    expect(readInvite(address.slice(address.indexOf('?')))).toEqual({
      email: 'nora+x@example.test',
      teamKeys: ['ENG', 'OPS'],
    });
  });

  it('with no team it asks for the address alone', () => {
    expect(
      readInvite(inviteAddress('a@example.test', []).slice('/settings/members'.length)),
    ).toEqual({
      email: 'a@example.test',
      teamKeys: [],
    });
  });

  it('asks for nothing without an address, or with an absurd one', () => {
    expect(readInvite('')).toBeNull();
    expect(readInvite('?teams=ENG')).toBeNull();
    expect(readInvite(`?invite=${'a'.repeat(300)}`)).toBeNull();
  });
});
