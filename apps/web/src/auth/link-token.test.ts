import { describe, expect, it } from 'vitest';
import { readLinkNext, readLinkToken, readLoginNext } from './link-token.ts';

const TOKEN = 'abcDEF123_-abcDEF123_-abcDEF123_-abcDEF123_-';

describe('readLinkToken', () => {
  it('reads the token from the fragment of the emailed link', () => {
    expect(readLinkToken(`#token=${TOKEN}`)).toBe(TOKEN);
  });

  it('finds it among other fragment parameters', () => {
    expect(readLinkToken(`#utm=x&token=${TOKEN}&y=1`)).toBe(TOKEN);
  });

  it('is null for no fragment, an empty one, or no token in it', () => {
    expect(readLinkToken('')).toBeNull();
    expect(readLinkToken('#')).toBeNull();
    expect(readLinkToken('#token=')).toBeNull();
    expect(readLinkToken('#other=1')).toBeNull();
  });

  it('is null for a value that cannot be a token (nothing odd is sent to the server)', () => {
    expect(readLinkToken('#token=has space')).toBeNull();
    expect(readLinkToken('#token=a%2Fb')).toBeNull();
    expect(readLinkToken(`#token=${'a'.repeat(300)}`)).toBeNull();
  });

  it('never reads a token from a query string', () => {
    expect(readLinkToken(`?token=${TOKEN}`)).toBeNull();
  });
});

describe('readLinkNext', () => {
  const NEXT = '/oauth/authorize/continue/AbCdEfGhIjKlMnOpQrStUv';

  it('reads the way back from the fragment, decoded', () => {
    expect(readLinkNext(`#token=${TOKEN}&next=${encodeURIComponent(NEXT)}`)).toBe(NEXT);
  });

  it('is null when there is none', () => {
    expect(readLinkNext('')).toBeNull();
    expect(readLinkNext(`#token=${TOKEN}`)).toBeNull();
    expect(readLinkNext('#next=')).toBeNull();
  });

  it('is null for anything but the continuation of an authorization request', () => {
    for (const next of [
      '//evil.test',
      'https://evil.test/oauth/authorize/continue/AbCdEfGhIjKlMnOpQrStUv',
      '/oauth/authorize/continue/../../x',
      '/oauth/authorize/continue/short',
      `${NEXT}?x=1`,
      `${NEXT}#x`,
      `${NEXT}/`,
      '/login',
      'javascript:alert(1)',
    ]) {
      expect(readLinkNext(`#token=${TOKEN}&next=${encodeURIComponent(next)}`), next).toBeNull();
    }
  });

  it('never reads it from a query string', () => {
    expect(readLinkNext(`?next=${encodeURIComponent(NEXT)}`)).toBeNull();
  });
});

describe('readLoginNext', () => {
  const NEXT = '/oauth/authorize/continue/AbCdEfGhIjKlMnOpQrStUv';

  it('reads the way back from the query of the sign-in page', () => {
    expect(readLoginNext(`?next=${encodeURIComponent(NEXT)}`)).toBe(NEXT);
  });

  it('is null for none, or for an address that is not a continuation', () => {
    expect(readLoginNext('')).toBeNull();
    expect(readLoginNext('?next=//evil.test')).toBeNull();
    expect(readLoginNext('?next=https://evil.test/')).toBeNull();
    expect(readLoginNext(`?next=${encodeURIComponent(`${NEXT}/x`)}`)).toBeNull();
  });
});
