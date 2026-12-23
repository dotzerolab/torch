import { describe, expect, it } from 'vitest';
import { createPersonalTokenInput, noControlOrFormatChars } from './mcp-access.ts';

const parse = (value: unknown) => createPersonalTokenInput.safeParse(value);

describe('createPersonalTokenInput', () => {
  it('takes a name, scopes and a lifetime, and defaults the lifetime to 90 days', () => {
    expect(parse({ name: 'Laptop', scopes: ['read'] })).toMatchObject({
      success: true,
      data: { name: 'Laptop', scopes: ['read'], expiresInDays: 90 },
    });
    for (const days of [30, 90, 365]) {
      expect(
        parse({ name: 'Laptop', scopes: ['read'], expiresInDays: days }).success,
        `${days}`,
      ).toBe(true);
    }
  });

  it('never an unlimited or an odd lifetime', () => {
    for (const days of [0, 1, 31, 91, 366, 3650, null, '90', Number.POSITIVE_INFINITY]) {
      expect(
        parse({ name: 'Laptop', scopes: ['read'], expiresInDays: days }).success,
        `${days}`,
      ).toBe(false);
    }
  });

  it('trims the name and keeps it between 1 and 80 characters', () => {
    expect(parse({ name: '  Laptop  ', scopes: ['read'] })).toMatchObject({
      data: { name: 'Laptop' },
    });
    expect(parse({ name: '   ', scopes: ['read'] }).success).toBe(false);
    expect(parse({ name: 'x'.repeat(80), scopes: ['read'] }).success).toBe(true);
    expect(parse({ name: 'x'.repeat(81), scopes: ['read'] }).success).toBe(false);
    expect(parse({ scopes: ['read'] }).success).toBe(false);
  });

  it('refuses control and format characters in the name', () => {
    for (const bad of ['a\nb', 'a\u0000b', 'a\u202Eb', 'a\u200Bb', 'a\u0085b', 'a\tb']) {
      expect(parse({ name: bad, scopes: ['read'] }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(noControlOrFormatChars('Portatile di Anna ✓')).toBe(true);
  });

  it('needs one to four known scopes, merges duplicates and orders them', () => {
    expect(parse({ name: 'a', scopes: [] }).success).toBe(false);
    expect(parse({ name: 'a', scopes: ['read', 'delete'] }).success).toBe(false);
    expect(parse({ name: 'a', scopes: 'read' }).success).toBe(false);
    expect(parse({ name: 'a', scopes: ['read', 'read', 'read', 'read', 'read'] }).success).toBe(
      false,
    );
    expect(parse({ name: 'a', scopes: ['handoffs', 'read', 'handoffs'] })).toMatchObject({
      data: { scopes: ['read', 'handoffs'] },
    });
  });

  it('refuses unknown keys', () => {
    expect(parse({ name: 'a', scopes: ['read'], rateLimitPerMinute: 6000 }).success).toBe(false);
    expect(parse({ name: 'a', scopes: ['read'], memberId: 'x' }).success).toBe(false);
  });
});
