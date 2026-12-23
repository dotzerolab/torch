import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { fetchClientMetadata } from './cimd.ts';
import {
  type AuthMethod,
  clientSecretFor,
  createDcrClientId,
  MAX_CLIENT_ID_LENGTH,
  type ResolvedClient,
  resolveClient,
  verifyClientSecret,
} from './clients.ts';
import { seal } from './seal.ts';

const key = new Uint8Array(randomBytes(48));
const otherKey = new Uint8Array(randomBytes(48));
const now = () => new Date('2026-12-23T10:00:00Z');

const cimdClient: ResolvedClient = {
  clientId: 'https://client.example.test/meta.json',
  kind: 'cimd',
  name: 'Example client',
  redirectUris: ['https://client.example.test/cb'],
  authMethod: 'none',
};
const cimd = vi.fn(async (id: string) => (id === cimdClient.clientId ? cimdClient : null));
const deps = { key, cimd: cimd as unknown as typeof fetchClientMetadata, now };

const registration = {
  name: 'Example client',
  redirectUris: ['https://client.example.test/cb', 'http://127.0.0.1:8000/callback'],
  authMethod: 'none' as AuthMethod,
};

describe('resolveClient', () => {
  it('an https client_id is resolved through the metadata document', async () => {
    cimd.mockClear();
    expect(await resolveClient(cimdClient.clientId, deps)).toEqual(cimdClient);
    expect(cimd).toHaveBeenCalledWith(cimdClient.clientId, { now });
    expect(await resolveClient('https://other.example.test/meta.json', deps)).toBeNull();
  });

  it('a dcr_ client_id resolves to the registration it carries', async () => {
    const id = createDcrClientId(key, registration, now());
    expect(id.startsWith('dcr_')).toBe(true);
    expect(await resolveClient(id, deps)).toEqual({
      clientId: id,
      kind: 'dcr',
      name: 'Example client',
      redirectUris: registration.redirectUris,
      authMethod: 'none',
    });
  });

  it('a dcr_ client_id needs the key that sealed it', async () => {
    const id = createDcrClientId(key, registration, now());
    expect(await resolveClient(id, { ...deps, key: null })).toBeNull();
    expect(await resolveClient(id, { ...deps, key: otherKey })).toBeNull();
  });

  it('a changed dcr_ client_id is unknown', async () => {
    const id = createDcrClientId(key, registration, now());
    for (let i = 4; i < id.length; i += 7) {
      const tampered = id.slice(0, i) + (id[i] === 'A' ? 'B' : 'A') + id.slice(i + 1);
      expect(await resolveClient(tampered, deps), `position ${i}`).toBeNull();
    }
  });

  it('a value sealed for another purpose is not a client', async () => {
    const payload = { n: 'x', r: ['https://client.example.test/cb'], m: 'none', t: 1 };
    for (const purpose of ['authreq', 'csrf'] as const) {
      expect(await resolveClient(`dcr_${seal(key, purpose, payload)}`, deps), purpose).toBeNull();
    }
    expect(await resolveClient(`dcr_${seal(key, 'dcr', payload)}`, deps)).not.toBeNull();
  });

  it('a validly sealed payload with a bad shape is not a client', async () => {
    const good = { n: 'x', r: ['https://client.example.test/cb'], m: 'none', t: 1 };
    for (const bad of [
      { ...good, r: [] },
      { ...good, r: ['javascript:alert(1)'] },
      { ...good, r: ['http://evil.test/cb'] },
      { ...good, r: Array.from({ length: 11 }, (_, i) => `https://a.test/${i}`) },
      { ...good, m: 'private_key_jwt' },
      { ...good, n: 7 },
      { ...good, t: 'now' },
      'text',
      null,
      [],
    ]) {
      expect(
        await resolveClient(`dcr_${seal(key, 'dcr', bad)}`, deps),
        JSON.stringify(bad),
      ).toBeNull();
    }
  });

  it('the name is cleaned again when it is read', async () => {
    const payload = {
      n: 'Example\u202Eevil',
      r: ['https://client.example.test/cb'],
      m: 'none',
      t: 1,
    };
    expect((await resolveClient(`dcr_${seal(key, 'dcr', payload)}`, deps))?.name).toBe(
      'Exampleevil',
    );
  });

  it('anything else is unknown and never reaches the fetch', async () => {
    cimd.mockClear();
    for (const id of [
      '',
      'abc',
      'dcr_',
      'dcr_abc',
      'http://client.example.test/meta.json',
      'ftp://client.example.test/meta.json',
      'HTTPS://client.example.test/meta.json',
      'xdcr_abc',
      `https://client.example.test/${'a'.repeat(MAX_CLIENT_ID_LENGTH)}`,
      `dcr_${'a'.repeat(MAX_CLIENT_ID_LENGTH)}`,
    ]) {
      expect(await resolveClient(id, deps), id.slice(0, 30)).toBeNull();
    }
    expect(await resolveClient(undefined as unknown as string, deps)).toBeNull();
    expect(cimd).not.toHaveBeenCalled();
  });
});

describe('client secrets', () => {
  it('are derived from the key and the client_id, 43 base64url characters', () => {
    const a = clientSecretFor(key, 'dcr_one');
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(clientSecretFor(key, 'dcr_one')).toBe(a);
    expect(clientSecretFor(key, 'dcr_two')).not.toBe(a);
    expect(clientSecretFor(otherKey, 'dcr_one')).not.toBe(a);
  });

  it('a confidential client is verified with its own secret and no other', () => {
    for (const authMethod of ['client_secret_basic', 'client_secret_post'] as const) {
      const client = { clientId: 'dcr_one', authMethod };
      const secret = clientSecretFor(key, 'dcr_one');
      expect(verifyClientSecret(client, secret, key)).toBe(true);
      expect(verifyClientSecret(client, `${secret}x`, key)).toBe(false);
      expect(verifyClientSecret(client, secret.slice(1), key)).toBe(false);
      expect(
        verifyClientSecret(
          client,
          `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`,
          key,
        ),
      ).toBe(false);
      expect(verifyClientSecret(client, clientSecretFor(key, 'dcr_two'), key)).toBe(false);
      expect(verifyClientSecret(client, clientSecretFor(otherKey, 'dcr_one'), key)).toBe(false);
      expect(verifyClientSecret(client, '', key)).toBe(false);
      expect(verifyClientSecret(client, undefined, key)).toBe(false);
      expect(verifyClientSecret(client, secret, null)).toBe(false);
    }
  });

  it('a public client must present no secret', () => {
    const client = { clientId: 'dcr_one', authMethod: 'none' as const };
    expect(verifyClientSecret(client, undefined, key)).toBe(true);
    expect(verifyClientSecret(client, '', key)).toBe(false);
    expect(verifyClientSecret(client, clientSecretFor(key, 'dcr_one'), key)).toBe(false);
  });

  it('the comparison is constant time', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'clients.ts'),
      'utf8',
    );
    expect(source).toMatch(/timingSafeEqual/);
  });

  it('a client secret is never a value that opens as a sealed one', async () => {
    // "secret." is not a seal purpose: the derived secret cannot stand in for the signature of a sealed value.
    const secret = clientSecretFor(key, 'dcr_one');
    const body = Buffer.from(JSON.stringify({ p: { n: 'x' } })).toString('base64url');
    const { unseal } = await import('./seal.ts');
    expect(unseal(key, 'dcr', `${body}.${secret}`, now())).toBeNull();
  });
});
