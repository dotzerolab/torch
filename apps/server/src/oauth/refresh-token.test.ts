import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isWellFormedSecret } from '../tokens/format.ts';
import { issueRefreshToken, readRefreshToken } from './refresh-token.ts';

const key = new Uint8Array(randomBytes(48));
const otherKey = new Uint8Array(randomBytes(48));

describe('refresh tokens that name their connection', () => {
  it('has the shape trchr_ + 43 characters . grant id . mac, and its hash is of the whole token', () => {
    const grantId = randomUUID();
    const made = issueRefreshToken(key, grantId);
    expect(made.secret).toMatch(/^trchr_[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
    expect(isWellFormedSecret('refresh', made.secret)).toBe(true);
    expect(made.hash).toBe(createHash('sha256').update(made.secret).digest('hex'));
    expect(issueRefreshToken(key, grantId).secret).not.toBe(made.secret);
  });

  it('reads back the connection it names, with a valid mac', () => {
    const grantId = randomUUID();
    const { secret } = issueRefreshToken(key, grantId);
    expect(readRefreshToken(key, secret)).toEqual({ grantId, macValid: true });
  });

  it('a token made with another key names the same connection but its mac is not valid', () => {
    const grantId = randomUUID();
    const { secret } = issueRefreshToken(otherKey, grantId);
    expect(readRefreshToken(key, secret)).toEqual({ grantId, macValid: false });
  });

  it('a changed random part, grant id or mac is not valid', () => {
    const grantId = randomUUID();
    const { secret } = issueRefreshToken(key, grantId);
    const [body = '', gid = '', mac = ''] = secret.split('.');
    // Changes the first character: the last one of a 22-character value has bits that carry nothing.
    const flip = (value: string) => `${value.startsWith('A') ? 'B' : 'A'}${value.slice(1)}`;
    const other = issueRefreshToken(key, randomUUID()).secret.split('.')[1] ?? '';
    for (const forged of [
      `${flip(body)}.${gid}.${mac}`,
      `${body}.${other}.${mac}`,
      `${body}.${gid}.${flip(mac)}`,
    ]) {
      expect(readRefreshToken(key, forged)?.macValid ?? false, forged).toBe(false);
    }
  });

  it('a value of the wrong shape reads as null', () => {
    const { secret } = issueRefreshToken(key, randomUUID());
    for (const bad of [
      '',
      'garbage',
      'trchr_',
      secret.slice(0, -1),
      `${secret}x`,
      secret.replace(/\./g, '-'),
      `trchr_${'a'.repeat(43)}`,
      `trcha_${secret.slice(6)}`,
    ]) {
      expect(readRefreshToken(key, bad), bad).toBeNull();
    }
  });

  it('refuses a key under 32 bytes', () => {
    expect(() => issueRefreshToken(new Uint8Array(8), randomUUID())).toThrow();
  });
});
