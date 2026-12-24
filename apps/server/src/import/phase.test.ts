import { describe, expect, it } from 'vitest';
import { LINEAR_HTTP } from './phase.ts';

describe('LINEAR_HTTP', () => {
  it('names two constant hosts and nothing else: the key is never sent anywhere that is not listed', () => {
    expect(LINEAR_HTTP).toEqual({
      apiUrl: 'https://api.linear.app/graphql',
      fileHosts: ['uploads.linear.app'],
    });
    expect(LINEAR_HTTP.localTest).toBeUndefined();
  });

  it('cannot be changed at run time', () => {
    expect(Object.isFrozen(LINEAR_HTTP)).toBe(true);
    expect(Object.isFrozen(LINEAR_HTTP.fileHosts)).toBe(true);
  });
});
