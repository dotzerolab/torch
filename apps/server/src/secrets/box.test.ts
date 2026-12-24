import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { importKeyContext, openSecret, sealSecret } from './box.ts';

const master = () => new Uint8Array(randomBytes(32));
// A key-shaped value made at run time; nothing like a real one is written in the repository.
const plain = () => `fixture-${randomBytes(24).toString('base64url')}`;
const context = () => importKeyContext(randomUUID(), randomUUID());

describe('the secret box', () => {
  it('round trip', () => {
    const m = master();
    const c = context();
    const p = plain();
    expect(openSecret(m, 'import-key', c, sealSecret(m, 'import-key', c, p))).toBe(p);
    // Also text that is not ASCII, and the empty text.
    for (const text of ['', 'ünïcode ✓ 😀', 'a'.repeat(10_000)]) {
      expect(openSecret(m, 'import-key', c, sealSecret(m, 'import-key', c, text))).toBe(text);
    }
  });

  it('two seals of one text differ', () => {
    const m = master();
    const c = context();
    const p = plain();
    const seals = new Set(Array.from({ length: 20 }, () => sealSecret(m, 'import-key', c, p)));
    expect(seals.size).toBe(20);
  });

  it('the text has the form v1.nonce.ciphertext.tag, in base64url', () => {
    const sealed = sealSecret(master(), 'import-key', context(), plain());
    const parts = sealed.split('.');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('v1');
    for (const part of parts.slice(1)) expect(part).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(parts[1] as string, 'base64url')).toHaveLength(12);
    expect(Buffer.from(parts[3] as string, 'base64url')).toHaveLength(16);
  });

  it('the sealed text does not contain the plain text', () => {
    const m = master();
    const p = plain();
    const sealed = sealSecret(m, 'import-key', context(), p);
    expect(sealed).not.toContain(p);
    expect(sealed).not.toContain(Buffer.from(p).toString('base64url'));
    expect(sealed).not.toContain(Buffer.from(p).toString('base64'));
    expect(sealed).not.toContain(Buffer.from(p).toString('hex'));
  });

  it('wrong context, wrong master, one changed character, v2 prefix: null', () => {
    const m = master();
    const c = context();
    const p = plain();
    const sealed = sealSecret(m, 'import-key', c, p);

    // Another connection's ciphertext does not open here, nor with another workspace's id in front.
    expect(openSecret(m, 'import-key', context(), sealed)).toBeNull();
    const [workspaceId, connectionId] = c.split(':') as [string, string];
    expect(
      openSecret(m, 'import-key', importKeyContext(randomUUID(), connectionId), sealed),
    ).toBeNull();
    expect(
      openSecret(m, 'import-key', importKeyContext(workspaceId, randomUUID()), sealed),
    ).toBeNull();
    expect(openSecret(master(), 'import-key', c, sealed)).toBeNull();
    // A purpose that is not the one it was sealed for (the key derived from the master differs).
    expect(openSecret(m, 'other' as 'import-key', c, sealed)).toBeNull();
    expect(openSecret(m, 'import-key', c, sealed.replace(/^v1\./, 'v2.'))).toBeNull();
    expect(openSecret(m, 'import-key', c, sealed)).toBe(p);

    // Every single character of the text matters, the unused bits of a last base64 character included.
    for (let i = 0; i < sealed.length; i++) {
      const original = sealed[i] as string;
      if (original === '.') continue;
      const swap = original === 'A' ? 'B' : 'A';
      const changed = sealed.slice(0, i) + swap + sealed.slice(i + 1);
      expect(openSecret(m, 'import-key', c, changed), `position ${i}`).toBeNull();
    }
  });

  it('malformed text is null, never an exception', () => {
    const m = master();
    const c = context();
    const sealed = sealSecret(m, 'import-key', c, plain());
    const [v, nonce, cipher, tag] = sealed.split('.') as [string, string, string, string];
    for (const bad of [
      '',
      'v1',
      'v1...',
      `${v}.${nonce}.${cipher}`,
      `${v}.${nonce}.${cipher}.${tag}.extra`,
      `${v}.${nonce.slice(2)}.${cipher}.${tag}`,
      `${v}.${nonce}.${cipher}.${tag.slice(2)}`,
      `${v}.${nonce}.${cipher}.${tag}=`,
      `${v}.${nonce}.${cipher} .${tag}`,
      `${v}.${nonce}.${cipher}.${Buffer.alloc(64).toString('base64url')}`,
    ]) {
      expect(openSecret(m, 'import-key', c, bad), bad).toBeNull();
    }
    expect(openSecret(m, 'import-key', c, undefined as unknown as string)).toBeNull();
    expect(openSecret(m, 'import-key', c, 42 as unknown as string)).toBeNull();
  });

  it('refuses a master key that is too short, without saying what it was', () => {
    const short = new Uint8Array(randomBytes(16));
    expect(() => sealSecret(short, 'import-key', context(), plain())).toThrow(/32/);
    expect(openSecret(short, 'import-key', context(), 'v1.a.b.c')).toBeNull();
  });

  it('keeps the master, the context and the plain text out of its error messages', () => {
    const p = plain();
    const short = new Uint8Array(randomBytes(16));
    let message = '';
    try {
      sealSecret(short, 'import-key', 'ctx-with-a-value', p);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain(p);
    expect(message).not.toContain('ctx-with-a-value');
    expect(message).not.toContain(Buffer.from(short).toString('base64url'));
  });
});
