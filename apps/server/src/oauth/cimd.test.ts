import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { redirectMatches } from '@torch/shared/oauth-redirect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClientMetadataCache, fetchClientMetadata } from './cimd.ts';
import { SafeFetchError, safeFetchJson } from './safe-fetch.ts';
import { makeSelfSignedCertificate } from './test-tls.ts';

const ID = 'https://client.example.test/oauth/metadata.json';
const T0 = new Date('2026-12-23T10:00:00Z');

function doc(extra: Record<string, unknown> = {}) {
  return {
    client_id: ID,
    client_name: 'Example client',
    redirect_uris: ['https://client.example.test/callback', 'http://127.0.0.1:3000/cb'],
    ...extra,
  };
}

/** A fetch that answers with `body` and records how it was called. */
function fakeFetch(body: unknown) {
  const fn = vi.fn(async (_url: string, _opts: unknown) => body);
  return fn as typeof fn & typeof safeFetchJson;
}

const deps = (fetch: typeof safeFetchJson, now = () => T0) => ({
  fetch,
  now,
  cache: createClientMetadataCache(),
});

describe('fetchClientMetadata', () => {
  it('returns the client of a valid document, fetched with the 5 s and 64 KiB limits', async () => {
    const fetch = fakeFetch(doc());
    const client = await fetchClientMetadata(ID, deps(fetch));
    expect(client).toEqual({
      clientId: ID,
      kind: 'cimd',
      name: 'Example client',
      redirectUris: ['https://client.example.test/callback', 'http://127.0.0.1:3000/cb'],
      authMethod: 'none',
    });
    expect(fetch).toHaveBeenCalledWith(ID, { timeoutMs: 5000, maxBytes: 64 * 1024 });
  });

  it('accepts token_endpoint_auth_method none and sanitises the name', async () => {
    const client = await fetchClientMetadata(
      ID,
      deps(
        fakeFetch(doc({ token_endpoint_auth_method: 'none', client_name: 'Example\u202Eevil' })),
      ),
    );
    expect(client?.name).toBe('Exampleevil');
  });

  it('client_id mismatch -> null', async () => {
    for (const clientId of [
      `${ID}x`,
      'https://other.example.test/oauth/metadata.json',
      undefined,
      42,
      null,
    ]) {
      expect(
        await fetchClientMetadata(ID, deps(fakeFetch(doc({ client_id: clientId })))),
        String(clientId),
      ).toBeNull();
    }
  });

  it('an invalid redirect -> null', async () => {
    for (const uris of [
      ['http://evil.test/cb'],
      ['javascript:alert(1)'],
      ['https://a.test/cb#x'],
      ['https://client.example.test/callback', 'myapp://cb'],
      [],
      'https://client.example.test/callback',
      [42],
      undefined,
      Array.from({ length: 11 }, (_, i) => `https://client.example.test/cb${i}`),
    ]) {
      expect(
        await fetchClientMetadata(ID, deps(fakeFetch(doc({ redirect_uris: uris })))),
        JSON.stringify(uris),
      ).toBeNull();
    }
    // Ten is the most.
    const ten = Array.from({ length: 10 }, (_, i) => `https://client.example.test/cb${i}`);
    expect(
      (await fetchClientMetadata(ID, deps(fakeFetch(doc({ redirect_uris: ten })))))?.redirectUris,
    ).toHaveLength(10);
  });

  it('a confidential auth method -> null', async () => {
    for (const method of ['client_secret_basic', 'client_secret_post', 'private_key_jwt', 7]) {
      expect(
        await fetchClientMetadata(ID, deps(fakeFetch(doc({ token_endpoint_auth_method: method })))),
        String(method),
      ).toBeNull();
    }
  });

  it('a document that is not an object -> null', async () => {
    for (const body of [null, 'text', 5, [], [doc()]]) {
      expect(await fetchClientMetadata(ID, deps(fakeFetch(body)))).toBeNull();
    }
  });

  it('a client_id that is not an acceptable address is never fetched', async () => {
    const fetch = fakeFetch(doc());
    for (const clientId of [
      'http://client.example.test/meta.json',
      'https://client.example.test',
      'https://client.example.test/',
      'https://client.example.test/a/../meta.json',
      'https://client.example.test/a/%2e%2e/meta.json',
      'https://client.example.test/a/./meta.json',
      'https://client.example.test/meta.json#frag',
      'https://user:pw@client.example.test/meta.json',
      'https://client.example.test/meta\u202E.json',
      'https://client.example.test/me\tta.json',
      'https://client.example.test/me\nta.json',
      'https://client.example.test/me ta.json',
      'https://client.example.test/me\\ta.json',
      'https://client.example.test/me\u0000ta.json',
      'https://client.example.test/me\u200Bta.json',
      'dcr_abc',
      'not a url',
      '',
      `https://client.example.test/${'a'.repeat(2048)}`,
    ]) {
      expect(await fetchClientMetadata(clientId, deps(fetch)), clientId).toBeNull();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a redirect address without a port on localhost is accepted and matches whatever port the client listens on', async () => {
    const client = await fetchClientMetadata(
      ID,
      deps(
        fakeFetch(
          doc({ redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'] }),
        ),
      ),
    );
    expect(client?.redirectUris).toEqual([
      'http://localhost/callback',
      'http://127.0.0.1/callback',
    ]);
    const registered = client?.redirectUris ?? [];
    expect(registered.some((uri) => redirectMatches(uri, 'http://localhost:51234/callback'))).toBe(
      true,
    );
    expect(registered.some((uri) => redirectMatches(uri, 'http://127.0.0.1:51234/callback'))).toBe(
      true,
    );
    expect(registered.some((uri) => redirectMatches(uri, 'http://[::1]:51234/callback'))).toBe(
      false,
    );
  });

  it('a query string is allowed in the address', async () => {
    const withQuery = 'https://client.example.test/meta.json?v=2';
    expect(
      (await fetchClientMetadata(withQuery, deps(fakeFetch(doc({ client_id: withQuery })))))
        ?.clientId,
    ).toBe(withQuery);
  });

  it('a failed fetch is null, whatever the reason, and is not cached', async () => {
    const fetch = vi.fn(async () => {
      throw new SafeFetchError('address', 'private');
    }) as unknown as typeof safeFetchJson;
    const d = deps(fetch);
    expect(await fetchClientMetadata(ID, d)).toBeNull();
    expect(await fetchClientMetadata(ID, d)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('an invalid document is not cached either', async () => {
    const fetch = fakeFetch(doc({ client_id: 'other' }));
    const d = deps(fetch);
    await fetchClientMetadata(ID, d);
    await fetchClientMetadata(ID, d);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('a second resolution within 10 minutes does not fetch again', async () => {
    let at = T0.getTime();
    const fetch = fakeFetch(doc());
    const d = deps(fetch, () => new Date(at));
    const first = await fetchClientMetadata(ID, d);
    at += 9 * 60_000 + 59_000;
    expect(await fetchClientMetadata(ID, d)).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    at += 2_000; // 10 minutes and 1 second after the fetch
    await fetchClientMetadata(ID, d);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('two resolutions at the same time share one fetch', async () => {
    let release: (value: unknown) => void = () => {};
    const fetch = vi.fn(
      () => new Promise((resolve) => (release = resolve)),
    ) as unknown as typeof safeFetchJson;
    const d = deps(fetch);
    const a = fetchClientMetadata(ID, d);
    const b = fetchClientMetadata(ID, d);
    await Promise.resolve();
    release(doc());
    expect((await a)?.clientId).toBe(ID);
    expect((await b)?.clientId).toBe(ID);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('holds at most 500 documents, dropping the oldest', async () => {
    const fetch = vi.fn(async (url: string) =>
      doc({ client_id: url }),
    ) as unknown as typeof safeFetchJson;
    const d = deps(fetch);
    for (let i = 0; i < 501; i++) {
      await fetchClientMetadata(`https://client.example.test/m/${i}.json`, d);
    }
    expect(d.cache.size).toBe(500);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(501);
    // The first one was dropped: asking again fetches again. The last one is still held.
    await fetchClientMetadata('https://client.example.test/m/500.json', d);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(501);
    await fetchClientMetadata('https://client.example.test/m/0.json', d);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(502);
  });

  it('the default fetch refuses a client_id that points inside the network', async () => {
    const request = vi.spyOn(https, 'request');
    for (const clientId of [
      'https://127.0.0.1/meta.json',
      'https://169.254.169.254/latest/meta.json',
      'https://[::1]/meta.json',
      'https://10.0.0.1/meta.json',
    ]) {
      expect(
        await fetchClientMetadata(clientId, { now: () => T0, cache: createClientMetadataCache() }),
      ).toBeNull();
    }
    expect(request).not.toHaveBeenCalled();
    request.mockRestore();
  });

  describe('against a local https server', () => {
    const NAME = 'client.example.test';
    const { key, cert } = makeSelfSignedCertificate([NAME]);
    let body = '';
    const server = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    });
    let port = 0;
    beforeAll(async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => {
      server.closeAllConnections();
      server.close();
    });

    it('reads a document over a real connection', async () => {
      const url = `https://${NAME}:${port}/meta.json`;
      body = JSON.stringify(doc({ client_id: url }));
      const lookup: LookupFunction = (_h, _o, cb) =>
        cb(null, [{ address: '127.0.0.1', family: 4 }]);
      // Test code passes the test-only options; fetchClientMetadata itself forwards only its own two limits.
      const fetch = ((u: string, o: { timeoutMs: number; maxBytes: number }) =>
        safeFetchJson(u, { ...o, allowPrivate: true, ca: cert, lookup })) as typeof safeFetchJson;
      const client = await fetchClientMetadata(url, deps(fetch));
      expect(client?.name).toBe('Example client');
    });
  });
});

describe('fetches in flight', () => {
  const idOf = (n: number) => `https://client${n}.example.test/oauth/metadata.json`;
  const docOf = (n: number) => ({
    client_id: idOf(n),
    client_name: `Client ${n}`,
    redirect_uris: [`https://client${n}.example.test/callback`],
  });

  /** A fetch that stays open until `release(n)` is called for its address. */
  function slowFetch() {
    const waiting = new Map<string, () => void>();
    const started: string[] = [];
    const fetch = vi.fn(
      (url: string) =>
        new Promise((resolve) => {
          started.push(url);
          waiting.set(url, () => resolve(docOf(Number(/client(\d+)\./.exec(url)?.[1]))));
        }),
    ) as unknown as typeof safeFetchJson;
    return {
      fetch,
      started,
      release: (n: number) => waiting.get(idOf(n))?.(),
      releaseAll: () => {
        for (const resolve of waiting.values()) resolve();
      },
    };
  }

  it('more than 20 at once: the 21st counts as unresolved and is not fetched', async () => {
    const slow = slowFetch();
    const running = Array.from({ length: 20 }, (_, n) =>
      fetchClientMetadata(idOf(n), deps(slow.fetch)),
    );
    expect(slow.started).toHaveLength(20);

    expect(await fetchClientMetadata(idOf(20), deps(slow.fetch))).toBeNull();
    expect(slow.started).toHaveLength(20);

    slow.releaseAll();
    for (const client of await Promise.all(running)) expect(client?.kind).toBe('cimd');
  });

  it('a finished fetch frees its place, a failed one too', async () => {
    const slow = slowFetch();
    const running = Array.from({ length: 20 }, (_, n) =>
      fetchClientMetadata(idOf(n), deps(slow.fetch)),
    );
    expect(await fetchClientMetadata(idOf(20), deps(slow.fetch))).toBeNull();

    slow.release(0);
    expect((await running[0])?.name).toBe('Client 0');
    const next = fetchClientMetadata(idOf(21), deps(slow.fetch));
    expect(slow.started).toContain(idOf(21));
    slow.releaseAll();
    expect((await next)?.name).toBe('Client 21');
    await Promise.all(running);

    // A fetch that throws gives its place back as well: 25 failures in a row never fill it.
    const failing = vi.fn(async () => {
      throw new SafeFetchError('address', 'no');
    }) as unknown as typeof safeFetchJson;
    for (let n = 0; n < 25; n++) {
      expect(await fetchClientMetadata(idOf(100 + n), deps(failing))).toBeNull();
    }
    expect(failing).toHaveBeenCalledTimes(25);
  });

  it('a cache hit and a second asker of the same address take no place', async () => {
    const slow = slowFetch();
    const shared = createClientMetadataCache();
    const make = { fetch: slow.fetch, now: () => T0, cache: shared };
    const first = fetchClientMetadata(idOf(0), make);
    const again = fetchClientMetadata(idOf(0), make);
    expect(slow.started).toHaveLength(1);
    slow.release(0);
    await Promise.all([first, again]);

    const others = Array.from({ length: 19 }, (_, n) =>
      fetchClientMetadata(idOf(n + 1), deps(slow.fetch)),
    );
    // 19 in flight, the cached one answers without a fetch, and one more still fits.
    expect((await fetchClientMetadata(idOf(0), make))?.name).toBe('Client 0');
    const last = fetchClientMetadata(idOf(50), deps(slow.fetch));
    expect(slow.started).toContain(idOf(50));
    slow.releaseAll();
    await Promise.all([...others, last]);
  });
});
