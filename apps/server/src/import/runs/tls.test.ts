import { describe, expect, it } from 'vitest';
import { tlsChecksOff } from './tls.ts';

describe('tlsChecksOff', () => {
  it('is true only for the value that turns the checks off', () => {
    expect(tlsChecksOff({ NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toBe(true);
    for (const value of [undefined, '', '1', 'false', ' 0', '00']) {
      expect(tlsChecksOff({ NODE_TLS_REJECT_UNAUTHORIZED: value }), String(value)).toBe(false);
    }
    expect(tlsChecksOff({})).toBe(false);
  });
});
