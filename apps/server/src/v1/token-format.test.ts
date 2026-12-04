import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateToken } from '../auth/tokens.ts';
import { generateServiceToken, isWellFormedServiceToken } from './token-format.ts';

describe('service token format', () => {
  it('a generated token is well formed, 48 characters, and its hash is 64 hex', () => {
    const { secret, hash, prefix } = generateServiceToken();

    expect(secret).toMatch(/^trch_[A-Za-z0-9_-]{43}$/);
    expect(secret).toHaveLength(48);
    expect(isWellFormedServiceToken(secret)).toBe(true);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash('sha256').update(secret).digest('hex'));
    expect(prefix).toBe(secret.slice(0, 11));
    expect(prefix).toHaveLength(11);
  });

  it('two tokens differ', () => {
    const a = generateServiceToken();
    const b = generateServiceToken();

    expect(a.secret).not.toBe(b.secret);
    expect(a.hash).not.toBe(b.hash);
    expect(a.prefix).not.toBe(b.prefix);
  });

  it('garbage, a session token and a truncated token are not well formed', () => {
    const { secret } = generateServiceToken();

    for (const bad of [
      undefined,
      null,
      42,
      '',
      'trch_',
      'garbage',
      generateToken(), // a bare session-style token has no prefix
      secret.slice(0, -1), // truncated
      `${secret}x`, // too long
      secret.replace('trch_', 'TRCH_'),
      `trch_${'!'.repeat(43)}`,
      ` ${secret}`,
      `${secret}\n`,
    ]) {
      expect(isWellFormedServiceToken(bad)).toBe(false);
    }
  });
});
