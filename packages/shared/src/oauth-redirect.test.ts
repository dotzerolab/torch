import { describe, expect, it } from 'vitest';
import { isAllowedRedirectUri, redirectMatches } from './oauth-redirect.ts';

describe('isAllowedRedirectUri', () => {
  it('allows https addresses and http on loopback', () => {
    for (const uri of [
      'https://app.example.test/cb',
      'https://app.example.test:8443/cb?x=1',
      'http://127.0.0.1:33418/callback',
      'http://[::1]:8080/cb',
      'http://localhost:6274/oauth/callback',
    ]) {
      expect(isAllowedRedirectUri(uri), uri).toBe(true);
    }
  });

  it('refuses everything else', () => {
    for (const uri of [
      'http://evil.test/cb',
      'http://127.0.0.2/cb',
      'http://localhost.evil.test/cb',
      'http://localhost.evil.test:8080/cb',
      'javascript:alert(1)',
      'https://a.test/cb#x',
      'https://a.test/cb#',
      'https://u:p@a.test/cb',
      'https://u@a.test/cb',
      'myapp://cb',
      'file:///etc/passwd',
      'data:text/html,x',
      '/relative',
      '',
      'not a url',
      `https://a.test/${'a'.repeat(2049 - 'https://a.test/'.length)}`,
    ]) {
      expect(isAllowedRedirectUri(uri), uri).toBe(false);
    }
  });

  it('accepts exactly 2048 characters', () => {
    const uri = `https://a.test/${'a'.repeat(2048 - 'https://a.test/'.length)}`;
    expect(uri).toHaveLength(2048);
    expect(isAllowedRedirectUri(uri)).toBe(true);
  });

  it('refuses a non-string without throwing', () => {
    expect(isAllowedRedirectUri(undefined as unknown as string)).toBe(false);
    expect(isAllowedRedirectUri(42 as unknown as string)).toBe(false);
  });
});

describe('redirectMatches', () => {
  it('is exact string equality', () => {
    expect(redirectMatches('https://a.test/cb', 'https://a.test/cb')).toBe(true);
    expect(redirectMatches('https://a.test/cb', 'https://a.test/cb/')).toBe(false);
    expect(redirectMatches('https://a.test/cb', 'https://A.test/cb')).toBe(false);
    expect(redirectMatches('https://a.test/cb', 'https://a.test/cb?x=1')).toBe(false);
  });

  it('ignores the port for the loopback hosts, localhost included', () => {
    expect(redirectMatches('http://localhost/callback', 'http://localhost:51234/callback')).toBe(
      true,
    );
    expect(redirectMatches('http://localhost:1/cb', 'http://localhost:2/cb')).toBe(true);
    expect(redirectMatches('http://127.0.0.1:1111/cb', 'http://127.0.0.1:33418/cb')).toBe(true);
    expect(redirectMatches('http://127.0.0.1/cb', 'http://127.0.0.1:33418/cb')).toBe(true);
    expect(redirectMatches('http://[::1]:1/cb', 'http://[::1]:9/cb')).toBe(true);
  });

  it('keeps path and query compared for loopback', () => {
    expect(redirectMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/other')).toBe(false);
    expect(redirectMatches('http://127.0.0.1:1/cb?a=1', 'http://127.0.0.1:2/cb?a=2')).toBe(false);
    expect(redirectMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb?a=1')).toBe(false);
  });

  it('does not ignore the port for https', () => {
    expect(redirectMatches('https://a.test/cb', 'https://a.test:8443/cb')).toBe(false);
    expect(redirectMatches('https://127.0.0.1:1/cb', 'https://127.0.0.1:2/cb')).toBe(false);
  });

  it('does not let a loopback registration match another host or scheme', () => {
    expect(redirectMatches('http://127.0.0.1:1/cb', 'http://[::1]:1/cb')).toBe(false);
    expect(redirectMatches('http://127.0.0.1:1/cb', 'https://127.0.0.1:1/cb')).toBe(false);
    expect(redirectMatches('http://127.0.0.1:1/cb', 'http://localhost:1/cb')).toBe(false);
    expect(redirectMatches('http://localhost/cb', 'http://127.0.0.1:1/cb')).toBe(false);
    expect(redirectMatches('http://localhost/cb', 'http://[::1]:1/cb')).toBe(false);
    expect(redirectMatches('http://localhost/cb', 'http://localhost.evil.test:1/cb')).toBe(false);
    expect(redirectMatches('http://localhost/cb', 'https://localhost:1/cb')).toBe(false);
    expect(redirectMatches('http://localhost/cb', 'http://localhost:1/other')).toBe(false);
    expect(redirectMatches('http://localhost/cb?a=1', 'http://localhost:1/cb?a=2')).toBe(false);
  });

  it('never matches an address that is not itself allowed', () => {
    expect(redirectMatches('http://evil.test/cb', 'http://evil.test/cb')).toBe(false);
    expect(redirectMatches('https://a.test/cb#x', 'https://a.test/cb#x')).toBe(false);
  });
});
