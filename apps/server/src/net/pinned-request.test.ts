import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeSelfSignedCertificate } from '../oauth/test-tls.ts';
import { isPublicAddress, PinnedRequestError, pinnedRequest } from './pinned-request.ts';

const NAME = 'files.example.test';

/** A resolver that answers with fixed addresses and counts its calls. */
function resolver(...answers: string[][]) {
  const calls: string[] = [];
  const lookup: LookupFunction = (hostname, _options, callback) => {
    calls.push(hostname);
    const addresses = answers[Math.min(calls.length - 1, answers.length - 1)] ?? [];
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );
  };
  return { lookup, calls };
}

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    const response = await promise;
    (response as IncomingMessage).destroy();
  } catch (error) {
    expect(error).toBeInstanceOf(PinnedRequestError);
    return (error as PinnedRequestError).code;
  }
  return 'resolved';
};

describe('isPublicAddress (moved here, same answers)', () => {
  it('is the function the oauth module re-exports', async () => {
    const oauth = await import('../oauth/safe-fetch.ts');
    expect(oauth.isPublicAddress).toBe(isPublicAddress);
    expect(isPublicAddress('8.8.8.8')).toBe(true);
    expect(isPublicAddress('169.254.169.254')).toBe(false);
  });
});

describe('pinnedRequest', () => {
  const { key, cert } = makeSelfSignedCertificate([NAME]);
  let hits = 0;
  let handler: (req: IncomingMessage, res: ServerResponse) => void = () => {};
  const server = https.createServer({ key, cert }, (req, res) => {
    hits += 1;
    handler(req, res);
  });
  let port = 0;
  const url = (path = '/file') => new URL(`https://${NAME}:${port}${path}`);
  /** What only test code passes: private addresses and any port are allowed, the certificate is the throw-away one. */
  const local = (extra: Record<string, unknown> = {}) => ({
    headers: {},
    timeoutMs: 2000,
    allowPrivate: true,
    ca: cert,
    lookup: resolver(['127.0.0.1']).lookup,
    ...extra,
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  afterEach(() => {
    hits = 0;
    vi.restoreAllMocks();
  });

  it('returns the response as soon as its headers are in, and follows nothing', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: 'https://elsewhere.example.test/x' });
      res.end();
    };
    const response = await pinnedRequest(url(), local());
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('https://elsewhere.example.test/x');
    response.destroy();
    expect(hits).toBe(1);
  });

  it('sends the headers it is given and nothing of its own but the host', async () => {
    let seen: Record<string, unknown> = {};
    handler = (req, res) => {
      seen = { ...req.headers };
      res.writeHead(200).end('ok');
    };
    const response = await pinnedRequest(
      url('/a?b=1'),
      local({ headers: { accept: '*/*', 'x-one': '1' } }),
    );
    response.resume();
    expect(seen.accept).toBe('*/*');
    expect(seen['x-one']).toBe('1');
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
    expect(seen.host).toBe(`${NAME}:${port}`);
  });

  it('refuses an address that is not public, before any connection is made', async () => {
    const request = vi.spyOn(https, 'request');
    for (const address of ['169.254.169.254', '10.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.1']) {
      const { lookup } = resolver([address]);
      const outcome = await codeOf(
        pinnedRequest(new URL(`https://${NAME}/file`), { headers: {}, timeoutMs: 1000, lookup }),
      );
      expect(outcome, address).toBe('address');
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a name with one public and one private answer', async () => {
    const request = vi.spyOn(https, 'request');
    for (const answers of [
      ['93.184.216.34', '10.0.0.1'],
      ['2606:4700:4700::1111', 'fd00::1'],
      [],
    ]) {
      expect(
        await codeOf(
          pinnedRequest(new URL(`https://${NAME}/file`), {
            headers: {},
            timeoutMs: 1000,
            lookup: resolver(answers).lookup,
          }),
        ),
        answers.join(),
      ).toBe('address');
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('checks an address written in the address itself, in every spelling, without resolving anything', async () => {
    const { lookup, calls } = resolver(['93.184.216.34']);
    const request = vi.spyOn(https, 'request');
    for (const target of [
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/doc',
      'https://[::1]/doc',
      'https://[::ffff:127.0.0.1]/doc',
      'https://[::ffff:7f00:1]/doc',
      'https://0x7f.1/doc',
      'https://2130706433/doc',
      'https://127.1/doc',
      'https://[fd00::1]/doc',
    ]) {
      expect(
        await codeOf(pinnedRequest(new URL(target), { headers: {}, timeoutMs: 1000, lookup })),
        target,
      ).toBe('address');
    }
    expect(calls).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('resolves once and connects to the checked answer, never to a second answer', async () => {
    handler = (_req, res) => void res.writeHead(200).end('ok');
    const { lookup, calls } = resolver(['127.0.0.1'], ['203.0.113.9'], ['203.0.113.9']);
    const response = await pinnedRequest(url(), local({ lookup }));
    response.resume();
    expect(calls).toHaveLength(1);
    expect(hits).toBe(1);
  });

  it('refuses http:, any port but 443, and credentials in the address', async () => {
    const request = vi.spyOn(https, 'request');
    const base = { headers: {}, timeoutMs: 1000, lookup: resolver(['93.184.216.34']).lookup };
    for (const target of [
      `http://${NAME}/doc`,
      `https://${NAME}:8443/doc`,
      `https://${NAME}:80/doc`,
      `https://u:p@${NAME}/doc`,
      `https://u@${NAME}/doc`,
      'ftp://files.example.test/doc',
    ]) {
      expect(await codeOf(pinnedRequest(new URL(target), base)), target).toBe('scheme');
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('a certificate that is not trusted fails, and a `ca` alone relaxes no other check', async () => {
    handler = (_req, res) => void res.writeHead(200).end('ok');
    expect(await codeOf(pinnedRequest(url(), local({ ca: undefined })))).toBe('network');
    // The throw-away certificate is trusted, but 127.0.0.1 is still not a public address.
    expect(
      await codeOf(
        pinnedRequest(new URL(`https://${NAME}/file`), {
          headers: {},
          timeoutMs: 1000,
          ca: cert,
          lookup: resolver(['127.0.0.1']).lookup,
        }),
      ),
    ).toBe('address');
  });

  it('a certificate that is not trusted is refused even when the environment says not to verify, and the server sees no request', async () => {
    handler = (_req, res) => void res.writeHead(200).end('ok');
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      expect(
        await codeOf(
          pinnedRequest(url(), local({ ca: undefined, headers: { authorization: 'secret' } })),
        ),
      ).toBe('network');
      expect(hits).toBe(0);
    } finally {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    }
  });

  it('the port override is a test option: without allowPrivate it is refused', async () => {
    const request = vi.spyOn(https, 'request');
    expect(
      await codeOf(
        pinnedRequest(new URL(`https://${NAME}/file`), {
          headers: {},
          timeoutMs: 1000,
          lookup: resolver(['93.184.216.34']).lookup,
          port: port,
        }),
      ),
    ).toBe('scheme');
    expect(request).not.toHaveBeenCalled();
  });

  it('with allowPrivate the port override reaches a server on that port, keeping the name and the Host header', async () => {
    let host = '';
    handler = (req, res) => {
      host = String(req.headers.host);
      res.writeHead(200).end('ok');
    };
    const response = await pinnedRequest(new URL(`https://${NAME}/file`), local({ port }));
    response.resume();
    expect(host).toBe(NAME);
  });

  it('times out when the headers never come, and when the resolver never answers', async () => {
    handler = () => {};
    expect(await codeOf(pinnedRequest(url(), local({ timeoutMs: 300 })))).toBe('timeout');
    const hung: LookupFunction = () => {};
    const started = Date.now();
    expect(
      await codeOf(
        pinnedRequest(new URL(`https://${NAME}/file`), {
          headers: {},
          timeoutMs: 300,
          lookup: hung,
        }),
      ),
    ).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a connection that cannot be made is a network error', async () => {
    const closed = https.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await codeOf(pinnedRequest(new URL(`https://${NAME}:${closedPort}/f`), local()))).toBe(
      'network',
    );
  });

  it('a signal that is already aborted, or aborted while waiting, ends the request', async () => {
    handler = () => {};
    const done = new AbortController();
    done.abort();
    expect(await codeOf(pinnedRequest(url(), local({ signal: done.signal })))).toBe('aborted');
    const later = new AbortController();
    const waiting = codeOf(pinnedRequest(url(), local({ timeoutMs: 5000, signal: later.signal })));
    setTimeout(() => later.abort(), 100);
    expect(await waiting).toBe('aborted');
  });
});
