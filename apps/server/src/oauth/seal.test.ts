import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { seal, unseal } from './seal.ts';

const key = new Uint8Array(randomBytes(48));
const otherKey = new Uint8Array(randomBytes(48));
const T0 = new Date('2026-12-23T10:00:00Z');
const b64 = (text: string) => Buffer.from(text).toString('base64url');

describe('seal and unseal', () => {
  it('seal then unseal returns the payload', () => {
    for (const payload of [
      { a: 1, b: ['x', null, true] },
      'text',
      7,
      [1, 2],
      { nested: { n: 'é😀' } },
    ]) {
      const value = seal(key, 'dcr', payload);
      expect(unseal(key, 'dcr', value, T0)).toEqual(payload);
    }
  });

  it('is base64url(json) . base64url(mac), with characters safe in a URL', () => {
    const value = seal(key, 'authreq', { x: 1 });
    expect(value).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  });

  it('the payload is signed, not hidden: it can be read without the key', () => {
    const value = seal(key, 'dcr', { name: 'visible' });
    const body = Buffer.from(value.split('.')[0] as string, 'base64url').toString();
    expect(body).toContain('visible');
  });

  it('a changed byte, another purpose, another key or an expired value -> null', () => {
    const value = seal(key, 'dcr', { n: 'x' }, new Date(T0.getTime() + 60_000));
    expect(unseal(key, 'dcr', value, T0)).toEqual({ n: 'x' });
    // another purpose: the three purposes never open each other's values
    expect(unseal(key, 'authreq', value, T0)).toBeNull();
    expect(unseal(key, 'csrf', value, T0)).toBeNull();
    // another key
    expect(unseal(otherKey, 'dcr', value, T0)).toBeNull();
    // expired
    expect(unseal(key, 'dcr', value, new Date(T0.getTime() + 60_000))).toBeNull();
    expect(unseal(key, 'dcr', value, new Date(T0.getTime() + 61_000))).toBeNull();
    expect(unseal(key, 'dcr', value, new Date(T0.getTime() + 59_999))).toEqual({ n: 'x' });
  });

  it('every changed character, in the payload or in the signature, gives null', () => {
    const value = seal(key, 'csrf', { s: 'session', r: 'request' });
    for (let i = 0; i < value.length; i++) {
      if (value[i] === '.') continue;
      const replacement = value[i] === 'A' ? 'B' : 'A';
      const tampered = value.slice(0, i) + replacement + value.slice(i + 1);
      expect(unseal(key, 'csrf', tampered, T0), `position ${i}`).toBeNull();
    }
  });

  it('a value without an expiry never expires', () => {
    const value = seal(key, 'dcr', { n: 1 });
    expect(unseal(key, 'dcr', value, new Date('2099-01-01T00:00:00Z'))).toEqual({ n: 1 });
  });

  it('the expiry is part of what is signed: it cannot be added, removed or moved', () => {
    const forever = seal(key, 'dcr', { n: 1 });
    const short = seal(key, 'dcr', { n: 1 }, new Date(T0.getTime() - 1));
    expect(unseal(key, 'dcr', short, T0)).toBeNull();
    // the signature of the expiring value on the payload of the one that never expires, and the other way round
    const swapped = `${forever.split('.')[0]}.${short.split('.')[1]}`;
    expect(unseal(key, 'dcr', swapped, T0)).toBeNull();
    const swapped2 = `${short.split('.')[0]}.${forever.split('.')[1]}`;
    expect(unseal(key, 'dcr', swapped2, T0)).toBeNull();
  });

  it('malformed values give null and never throw', () => {
    const good = seal(key, 'dcr', { n: 1 });
    const [body, mac] = good.split('.') as [string, string];
    for (const value of [
      '',
      '.',
      'a',
      'a.b',
      `${body}`,
      `${body}.`,
      `.${mac}`,
      `${body}.${mac}.extra`,
      `${body}.${mac}=`,
      `${body}+.${mac}`,
      `${body}.${mac.slice(0, -1)}`,
      `${body}.${mac}A`,
      `${body} .${mac}`,
      `${body}\n.${mac}`,
      'x'.repeat(10_000),
    ]) {
      expect(unseal(key, 'dcr', value, T0), JSON.stringify(value).slice(0, 40)).toBeNull();
    }
    for (const value of [undefined, null, 5, {}, []]) {
      expect(unseal(key, 'dcr', value as unknown as string, T0)).toBeNull();
    }
  });

  it('a correctly signed value that is not JSON gives null', () => {
    const payload = b64('not json');
    const mac = createHmac('sha256', key).update(`dcr.${payload}`).digest('base64url');
    expect(unseal(key, 'dcr', `${payload}.${mac}`, T0)).toBeNull();
  });

  it('a value signed with the same key but the wrong input layout is refused', () => {
    // The signed text is purpose + "." + payload: signing the payload alone, or another separator, does not open it.
    const payload = b64(JSON.stringify({ p: { n: 1 } }));
    for (const input of [payload, `dcr:${payload}`, `dcr${payload}`, `secret.${payload}`]) {
      const mac = createHmac('sha256', key).update(input).digest('base64url');
      expect(unseal(key, 'dcr', `${payload}.${mac}`, T0), input.slice(0, 12)).toBeNull();
    }
    const good = createHmac('sha256', key).update(`dcr.${payload}`).digest('base64url');
    expect(unseal(key, 'dcr', `${payload}.${good}`, T0)).toEqual({ n: 1 });
  });

  it('a key shorter than 32 bytes is refused for both directions', () => {
    const weak = new Uint8Array(randomBytes(16));
    expect(() => seal(weak, 'dcr', { n: 1 })).toThrow(/32 bytes/);
    expect(unseal(weak, 'dcr', seal(key, 'dcr', { n: 1 }), T0)).toBeNull();
  });

  it('compares the signature in constant time', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'seal.ts'), 'utf8');
    expect(source).toMatch(/timingSafeEqual/);
  });
});
