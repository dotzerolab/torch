import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateToken } from '../auth/tokens.ts';
import { generateServiceToken, isWellFormedServiceToken } from '../v1/token-format.ts';
import {
  generateSecret,
  isWellFormedSecret,
  MEMBER_TOKEN_PREFIXES,
  type SecretKind,
  secretKindOf,
} from './format.ts';

// The refresh token is made by oauth/refresh-token.ts (it names its connection and carries a MAC): its own tests.
const KINDS = (Object.keys(MEMBER_TOKEN_PREFIXES) as SecretKind[]).filter(
  (kind) => kind !== 'refresh',
);

describe('member secret format', () => {
  it('secrets have the prefix of their kind and 43 characters, and differ each time', () => {
    for (const kind of KINDS) {
      const a = generateSecret(kind);
      const b = generateSecret(kind);
      const prefix = MEMBER_TOKEN_PREFIXES[kind];

      expect(a.secret.startsWith(prefix), kind).toBe(true);
      expect(a.secret.slice(prefix.length), kind).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(a.secret).toHaveLength(prefix.length + 43);
      expect(isWellFormedSecret(kind, a.secret), kind).toBe(true);
      expect(a.hash).toBe(createHash('sha256').update(a.secret).digest('hex'));
      expect(a.prefix).toBe(a.secret.slice(0, 10));
      expect(a.prefix).toHaveLength(10);
      expect(a.secret).not.toBe(b.secret);
      expect(a.hash).not.toBe(b.hash);
    }
  });

  it('the four prefixes are the documented ones and none contains another', () => {
    expect(MEMBER_TOKEN_PREFIXES).toEqual({
      personal: 'trchp_',
      access: 'trcha_',
      refresh: 'trchr_',
      code: 'trchc_',
    });
  });

  it('a secret is well formed only for its own kind', () => {
    for (const kind of KINDS) {
      const { secret } = generateSecret(kind);
      for (const other of KINDS) expect(isWellFormedSecret(other, secret)).toBe(kind === other);
      expect(secretKindOf(secret)).toBe(kind);
    }
  });

  it('a service token is never well formed as a member token and the reverse', () => {
    const service = generateServiceToken().secret;
    for (const kind of KINDS) {
      expect(isWellFormedSecret(kind, service), kind).toBe(false);
      expect(isWellFormedServiceToken(generateSecret(kind).secret), kind).toBe(false);
    }
    expect(secretKindOf(service)).toBeNull();
  });

  it('garbage, a session token, a truncated and a padded secret are not well formed', () => {
    for (const kind of KINDS) {
      const { secret } = generateSecret(kind);
      for (const bad of [
        undefined,
        null,
        42,
        {},
        '',
        MEMBER_TOKEN_PREFIXES[kind],
        'garbage',
        generateToken(),
        secret.slice(0, -1),
        `${secret}x`,
        secret.replace(MEMBER_TOKEN_PREFIXES[kind], MEMBER_TOKEN_PREFIXES[kind].toUpperCase()),
        `${MEMBER_TOKEN_PREFIXES[kind]}${'!'.repeat(43)}`,
        ` ${secret}`,
        `${secret}\n`,
      ]) {
        expect(isWellFormedSecret(kind, bad), `${kind}: ${JSON.stringify(bad)}`).toBe(false);
      }
    }
    expect(secretKindOf('nonsense')).toBeNull();
    expect(secretKindOf(undefined)).toBeNull();
  });
});
