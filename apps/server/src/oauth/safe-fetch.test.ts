import { readdirSync, readFileSync, statSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { isPublicAddress, SafeFetchError, safeFetchJson } from './safe-fetch.ts';
import { makeSelfSignedCertificate } from './test-tls.ts';

const NAME = 'metadata.example.test';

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

describe('isPublicAddress', () => {
  it('refuses loopback, private, link-local, CGNAT, multicast, reserved and documentation ranges', () => {
    for (const ip of [
      '127.0.0.1',
      '127.255.255.254',
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '169.254.0.1',
      '100.64.0.1',
      '100.127.255.255',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.1',
      '::',
      '::1',
      'fe80::1',
      'febf::1',
      'fc00::1',
      'fd12:3456::1',
      'fec0::1',
      'ff02::1',
      'ff00::',
      '2001:db8::1',
      '2001::1',
      '2001:2::1',
      '2001:10::1',
      '3fff::1',
      '100::1',
      '::2',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::ffff:a9fe:a9fe',
      '::ffff:192.168.0.1',
      '::ffff:0:0',
      '0:0:0:0:0:ffff:7f00:1',
      '64:ff9b::7f00:1',
      '64:ff9b::a00:1',
      '2002:7f00:1::1',
      '2002:a9fe:a9fe::1',
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });

  it('refuses anything that is not a plain address', () => {
    for (const text of [
      '',
      'localhost',
      'not an ip',
      '127.1',
      '0x7f.0.0.1',
      '2130706433',
      '127.0.0.1 ',
      '127.0.0.1/8',
      '[::1]',
      'fe80::1%eth0',
      '8.8.8.8%eth0',
      '1.2.3',
      '256.1.1.1',
    ]) {
      expect(isPublicAddress(text), JSON.stringify(text)).toBe(false);
    }
  });

  it('accepts public addresses next to the refused ranges', () => {
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '169.253.255.255',
      '169.255.0.1',
      '11.0.0.1',
      '192.0.1.1',
      '192.169.0.1',
      '198.17.255.255',
      '198.20.0.1',
      '203.0.114.1',
      '223.255.255.255',
      '2606:4700:4700::1111',
      '2a00:1450:4001::1',
      '2001:4860:4860::8888',
      '2001:200::1',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
      '64:ff9b::808:808',
      '2002:808:808::1',
    ]) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });
});

describe('safeFetchJson', () => {
  const { key, cert } = makeSelfSignedCertificate([NAME]);
  let hits = 0;
  let handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) => void = () => {};
  const server = https.createServer({ key, cert }, (req, res) => {
    hits += 1;
    handler(req, res);
  });
  let port = 0;
  const url = (path = '/doc') => `https://${NAME}:${port}${path}`;
  /** What only test code passes: private addresses and any port are allowed, the certificate is the throw-away one. */
  const local = (extra: Record<string, unknown> = {}) => ({
    timeoutMs: 2000,
    maxBytes: 64 * 1024,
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

  const code = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(SafeFetchError);
      return (error as SafeFetchError).code;
    }
    return 'resolved';
  };
  const sendJson = (body: string, headers: Record<string, string> = {}) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', ...headers });
      res.end(body);
    };
  };

  it('returns the parsed document', async () => {
    sendJson('{"client_id":"x","n":[1,2]}');
    await expect(safeFetchJson(url(), local())).resolves.toEqual({ client_id: 'x', n: [1, 2] });
    expect(hits).toBe(1);
  });

  it('accepts a content type with parameters, in any case', async () => {
    sendJson('{"a":1}', { 'content-type': 'Application/JSON; charset=utf-8' });
    await expect(safeFetchJson(url(), local())).resolves.toEqual({ a: 1 });
  });

  it('sends no cookie or authorization and asks for JSON only', async () => {
    let seen: Record<string, unknown> = {};
    handler = (req, res) => {
      seen = { ...req.headers };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    };
    await safeFetchJson(url(), local());
    expect(seen.accept).toBe('application/json');
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
    expect(seen.host).toBe(`${NAME}:${port}`);
  });

  it('refuses an address that is not public, before any connection is made', async () => {
    const request = vi.spyOn(https, 'request');
    for (const address of ['169.254.169.254', '10.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.1']) {
      const { lookup } = resolver([address]);
      const outcome = await code(
        safeFetchJson(`https://${NAME}/doc`, { timeoutMs: 1000, maxBytes: 1024, lookup }),
      );
      expect(outcome, address).toBe('address');
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('a name that resolves to 127.0.0.1 is refused, and so is one with a public and a private address', async () => {
    const request = vi.spyOn(https, 'request');
    expect(
      await code(
        safeFetchJson(`https://${NAME}/doc`, {
          timeoutMs: 1000,
          maxBytes: 1024,
          lookup: resolver(['127.0.0.1']).lookup,
        }),
      ),
    ).toBe('address');
    expect(
      await code(
        safeFetchJson(`https://${NAME}/doc`, {
          timeoutMs: 1000,
          maxBytes: 1024,
          lookup: resolver(['93.184.216.34', '10.0.0.1']).lookup,
        }),
      ),
    ).toBe('address');
    expect(
      await code(
        safeFetchJson(`https://${NAME}/doc`, {
          timeoutMs: 1000,
          maxBytes: 1024,
          lookup: resolver(['2606:4700:4700::1111', 'fd00::1']).lookup,
        }),
      ),
    ).toBe('address');
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a name that does not resolve or resolves to nothing', async () => {
    const failing: LookupFunction = (_host, _options, callback) =>
      callback(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }), '', 4);
    expect(
      await code(
        safeFetchJson(`https://${NAME}/doc`, { timeoutMs: 1000, maxBytes: 1024, lookup: failing }),
      ),
    ).toBe('address');
    expect(
      await code(
        safeFetchJson(`https://${NAME}/doc`, {
          timeoutMs: 1000,
          maxBytes: 1024,
          lookup: resolver([]).lookup,
        }),
      ),
    ).toBe('address');
  });

  it('checks an address written in the URL itself, in every spelling, without resolving anything', async () => {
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
        await code(safeFetchJson(target, { timeoutMs: 1000, maxBytes: 1024, lookup })),
        target,
      ).toBe('address');
    }
    expect(calls).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('resolves once and connects to the checked answer, never to a second answer', async () => {
    sendJson('{"ok":true}');
    // First answer: the address that is checked and then connected to. A later resolution would say a private
    // address of another host; a client that resolved again would not reach this server.
    const { lookup, calls } = resolver(['127.0.0.1'], ['203.0.113.9'], ['203.0.113.9']);
    await expect(safeFetchJson(url(), local({ lookup }))).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(hits).toBe(1);
  });

  it('pins the connection: the system resolver is never asked for the name', async () => {
    sendJson('{"ok":true}');
    // The name only exists in the injected resolver; a connection that used the system resolver would fail.
    await expect(safeFetchJson(url(), local())).resolves.toEqual({ ok: true });
  });

  it('refuses http: and any port but 443, and credentials in the address', async () => {
    const request = vi.spyOn(https, 'request');
    const base = { timeoutMs: 1000, maxBytes: 1024, lookup: resolver(['93.184.216.34']).lookup };
    for (const target of [
      `http://${NAME}/doc`,
      `https://${NAME}:8443/doc`,
      `https://${NAME}:80/doc`,
      `https://u:p@${NAME}/doc`,
      'ftp://metadata.example.test/doc',
      'not a url',
      '',
    ]) {
      expect(await code(safeFetchJson(target, base)), target).toBe('scheme');
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('a 302 is refused and not followed', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: `https://${NAME}:${port}/elsewhere` });
      res.end();
    };
    expect(await code(safeFetchJson(url(), local()))).toBe('redirect');
    expect(hits).toBe(1);
  });

  it('refuses other statuses', async () => {
    for (const status of [201, 204, 400, 404, 500]) {
      handler = (_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end('{}');
      };
      expect(await code(safeFetchJson(url(), local())), String(status)).toBe('status');
    }
  });

  it('text/html and a missing content type are refused', async () => {
    sendJson('{}', { 'content-type': 'text/html' });
    expect(await code(safeFetchJson(url(), local()))).toBe('type');
    sendJson('{}', { 'content-type': 'application/jsonp' });
    expect(await code(safeFetchJson(url(), local()))).toBe('type');
    handler = (_req, res) => {
      res.writeHead(200);
      res.end('{}');
    };
    expect(await code(safeFetchJson(url(), local()))).toBe('type');
  });

  it('a 10 MiB body is cut at the limit, with or without a declared length', async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    let written = 0;
    sendJson('');
    handler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(10 * 1024 * 1024),
      });
      const pump = () => {
        for (let i = 0; i < 160; i++) {
          if (res.destroyed) return;
          written += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      pump();
    };
    expect(await code(safeFetchJson(url(), local()))).toBe('size');

    written = 0;
    handler = (_req, res) => {
      // No content-length: chunked, so only the running count can stop it.
      res.writeHead(200, { 'content-type': 'application/json' });
      const pump = () => {
        for (let i = 0; i < 160; i++) {
          if (res.destroyed) return;
          written += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      pump();
    };
    expect(await code(safeFetchJson(url(), local()))).toBe('size');
    // It stopped reading long before the end (socket buffers allow some overshoot).
    expect(written).toBeLessThan(10 * 1024 * 1024);
  });

  it('a body of exactly the limit is accepted and one byte more is not', async () => {
    const pad = (n: number) => `{"a":"${'x'.repeat(n - 8)}"}`;
    sendJson(pad(1024));
    await expect(safeFetchJson(url(), local({ maxBytes: 1024 }))).resolves.toBeTruthy();
    sendJson(pad(1025));
    expect(await code(safeFetchJson(url(), local({ maxBytes: 1024 })))).toBe('size');
  });

  it('a body that trickles past the time limit times out', async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"a":"');
      timer = setInterval(() => res.write('x'), 50);
      res.on('close', () => clearInterval(timer));
    };
    const started = Date.now();
    expect(await code(safeFetchJson(url(), local({ timeoutMs: 400 })))).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
    clearInterval(timer);
  });

  it('a server that never answers times out', async () => {
    handler = () => {};
    expect(await code(safeFetchJson(url(), local({ timeoutMs: 300 })))).toBe('timeout');
  });

  it('a resolver that never answers times out', async () => {
    const hung: LookupFunction = () => {};
    const started = Date.now();
    expect(
      await code(
        safeFetchJson(`https://${NAME}/doc`, { timeoutMs: 300, maxBytes: 1024, lookup: hung }),
      ),
    ).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('invalid JSON and invalid UTF-8 are refused', async () => {
    sendJson('{not json');
    expect(await code(safeFetchJson(url(), local()))).toBe('json');
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]));
    };
    expect(await code(safeFetchJson(url(), local()))).toBe('json');
  });

  it('refuses a certificate it does not trust', async () => {
    sendJson('{}');
    // No `ca`: the throw-away certificate is not trusted.
    expect(await code(safeFetchJson(url(), local({ ca: undefined })))).toBe('network');
  });

  it('a connection that cannot be made is a network error', async () => {
    const closed = https.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await code(safeFetchJson(`https://${NAME}:${closedPort}/doc`, local()))).toBe('network');
  });

  it('the test-only switches are named only by the files that may', () => {
    const root = dirname(dirname(fileURLToPath(import.meta.url))); // apps/server/src
    const found: Record<'allowPrivate' | 'localTest', string[]> = {
      allowPrivate: [],
      localTest: [],
    };
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
          const text = readFileSync(path, 'utf8');
          const name = path.slice(root.length + 1);
          if (/allowPrivate/.test(text)) found.allowPrivate.push(name);
          if (/localTest/.test(text)) found.localTest.push(name);
        }
      }
    };
    walk(root);
    // `allowPrivate` (private addresses and any port): the guarded request, its one older caller, and the file download.
    const allowed = ['import/files/download.ts', 'net/pinned-request.ts', 'oauth/safe-fetch.ts'];
    expect(found.allowPrivate.filter((name) => !allowed.includes(name))).toEqual([]);
    expect(found.allowPrivate).toContain('net/pinned-request.ts');
    expect(found.allowPrivate).toContain('oauth/safe-fetch.ts');
    // `localTest` (the stand-in of the source): where the addresses are written, the two clients, and the stand-in itself.
    const localAllowed = [
      'import/files/download.ts',
      'import/linear/client.ts',
      'import/phase.ts',
      'test/linear/server.ts',
    ];
    expect(found.localTest.filter((name) => !localAllowed.includes(name))).toEqual([]);
  });
});
