import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSelfSignedCertificate } from '../../oauth/test-tls.ts';
import { smallWorld } from '../../test/linear/fixtures.ts';
import { type FakeLinear, startFakeLinear } from '../../test/linear/server.ts';
import type { ImportHttp } from '../phase.ts';
import {
  type DownloadInput,
  type DownloadResult,
  discardDownload,
  downloadFile,
  removeActiveDownloadsSync,
  sweepStaleDownloads,
} from './download.ts';

const FILES = 'uploads.linear.app';
const CDN = 'cdn.example.test';
const OTHER = 'other.example.test';
const KEY = `test-key-${randomBytes(12).toString('hex')}`;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n');

describe('downloadFile', () => {
  const { key, cert } = makeSelfSignedCertificate([FILES, CDN, OTHER]);
  type Seen = {
    host: string;
    authorization: string | undefined;
    path: string;
    headers: IncomingMessage['headers'];
  };
  let seen: Seen[] = [];
  let handler: (req: IncomingMessage, res: ServerResponse, hop: Seen) => void = () => {};
  const server = https.createServer({ key, cert }, (req, res) => {
    const hop: Seen = {
      host: String(req.headers.host),
      authorization: req.headers.authorization,
      path: req.url ?? '',
      headers: req.headers,
    };
    seen.push(hop);
    handler(req, res, hop);
  });
  let port = 0;
  let tempRoot = '';

  /** Names the stand-in answers for; everything else resolves to a private address, as a hostile name would. */
  const lookup: LookupFunction = (hostname, _options, callback) => {
    const address = [FILES, CDN, OTHER].includes(hostname) ? '127.0.0.1' : '10.0.0.5';
    callback(null, [{ address, family: 4 }]);
  };
  const http = (): ImportHttp => ({
    apiUrl: 'https://api.example.test/graphql',
    fileHosts: [FILES],
    localTest: { ca: cert, lookup, port, hosts: [FILES, CDN] },
  });
  const run = (path: string, extra: Partial<DownloadInput> = {}): Promise<DownloadResult> =>
    downloadFile({
      http: http(),
      key: KEY,
      url: `https://${FILES}${path}`,
      maxBytes: 1024 * 1024,
      tempRoot,
      ...extra,
    });
  const send = (status: number, body: Buffer | string, headers: Record<string, string> = {}) => {
    handler = (_req, res) => {
      res.writeHead(status, headers);
      res.end(body);
    };
  };
  const ok = (result: DownloadResult) => {
    if (!result.ok) throw new Error(`expected a file, got ${result.code}`);
    return result;
  };
  const leftovers = () => readdirSync(tempRoot);

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'download-test-'));
  });
  afterEach(async () => {
    seen = [];
    vi.restoreAllMocks();
    await rm(tempRoot, { recursive: true, force: true });
  });

  // ---- where the key may go

  it('sends the key on the first request, bare, and asks for no compression', async () => {
    send(200, PNG);
    const result = ok(await run('/a.png'));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.authorization).toBe(KEY);
    expect(seen[0]?.headers['accept-encoding']).toBe('identity');
    expect(seen[0]?.headers.cookie).toBeUndefined();
    await discardDownload(result.path);
  });

  it('a redirect to another host receives no Authorization header', async () => {
    handler = (_req, res, hop) => {
      if (hop.host === FILES) res.writeHead(302, { location: `https://${CDN}/signed/a.png` }).end();
      else res.writeHead(200).end(PNG);
    };
    const result = ok(await run('/a.png'));
    expect(seen.map((s) => [s.host, s.authorization])).toEqual([
      [FILES, KEY],
      [CDN, undefined],
    ]);
    await discardDownload(result.path);
  });

  it('the key does not come back after a redirect to the first host', async () => {
    handler = (_req, res, hop) => {
      if (hop.path === '/a.png') res.writeHead(302, { location: `https://${CDN}/hop` }).end();
      else if (hop.path === '/hop')
        res.writeHead(302, { location: `https://${FILES}/b.png` }).end();
      else res.writeHead(200).end(PNG);
    };
    const result = ok(await run('/a.png'));
    expect(seen.map((s) => [s.host, s.authorization])).toEqual([
      [FILES, KEY],
      [CDN, undefined],
      [FILES, undefined],
    ]);
    await discardDownload(result.path);
  });

  it('a relative redirect stays on the same host, still without the key', async () => {
    handler = (_req, res, hop) => {
      if (hop.path === '/a.png') res.writeHead(307, { location: '/real/a.png' }).end();
      else res.writeHead(200).end(PNG);
    };
    const result = ok(await run('/a.png'));
    expect(seen.map((s) => [s.path, s.authorization])).toEqual([
      ['/a.png', KEY],
      ['/real/a.png', undefined],
    ]);
    await discardDownload(result.path);
  });

  it('more than two redirects is refused', async () => {
    handler = (_req, res, hop) => {
      res.writeHead(302, { location: `https://${CDN}/${hop.path.length + 1}` }).end();
    };
    const result = await run('/a');
    expect(result).toEqual({ ok: false, code: 'redirect' });
    expect(seen).toHaveLength(3);
    expect(leftovers()).toEqual([]);
  });

  it('a redirect with no usable target, or to http:, or to another scheme is refused', async () => {
    for (const location of [
      undefined,
      'http://cdn.example.test/x',
      'ftp://cdn.example.test/x',
      'https://',
    ]) {
      handler = (_req, res) => {
        res.writeHead(302, location ? { location } : {}).end();
      };
      expect(await run('/a'), String(location)).toEqual({ ok: false, code: 'redirect' });
    }
    expect(leftovers()).toEqual([]);
  });

  it('a redirect to 169.254.169.254, 10.0.0.1, [::1] is refused, and so is a name that resolves to a private address', async () => {
    for (const target of [
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/x',
      'https://[::1]/x',
      'https://[::ffff:127.0.0.1]/x',
      'https://127.1/x',
      'https://2130706433/x',
      `https://${OTHER}/x`, // resolves to 127.0.0.1, and the stand-in did not list it
      'https://nowhere.example.test/x', // resolves to 10.0.0.5
    ]) {
      seen = [];
      handler = (_req, res) => {
        res.writeHead(302, { location: target }).end();
      };
      expect(await run('/a'), target).toEqual({ ok: false, code: 'address' });
      expect(seen, target).toHaveLength(1);
    }
    expect(leftovers()).toEqual([]);
  });

  it('an address outside the files host is refused before any request', async () => {
    const request = vi.spyOn(https, 'request');
    for (const url of [
      `https://${CDN}/a.png`,
      `https://${FILES}.evil.example.test/a.png`,
      `https://${FILES}./a.png`,
      `https://${FILES}:8443/a.png`,
      `https://user:pass@${FILES}/a.png`,
      `https://${FILES}@${CDN}/a.png`,
      `http://${FILES}/a.png`,
      `ftp://${FILES}/a.png`,
      'https://127.0.0.1/a.png',
      'not an address',
      '',
    ]) {
      expect(await run('', { url }), url).toEqual({ ok: false, code: 'address' });
    }
    expect(request).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('the host name is matched as the address parser reads it: case and an explicit 443 are the same host', async () => {
    send(200, PNG);
    const result = ok(await run('', { url: 'https://UPLOADS.Linear.APP:443/a.png' }));
    expect(seen).toHaveLength(1);
    await discardDownload(result.path);
  });

  it('without the stand-in options the same checks run in full: the files host itself needs a public address', async () => {
    // No `localTest`: nothing may reach this machine, whatever the name (no network is used: the address is a literal).
    const request = vi.spyOn(https, 'request');
    const result = await downloadFile({
      http: { apiUrl: 'https://api.example.test/graphql', fileHosts: ['10.0.0.9'] },
      key: KEY,
      url: 'https://10.0.0.9/a.png',
      maxBytes: 1024,
      tempRoot,
    });
    expect(result).toEqual({ ok: false, code: 'address' });
    expect(request).not.toHaveBeenCalled();
  });

  // ---- what comes back

  it('maps the statuses of the source', async () => {
    for (const [status, code] of [
      [404, 'not_found'],
      [410, 'not_found'],
      [401, 'forbidden'],
      [403, 'forbidden'],
      [500, 'network'],
      [502, 'network'],
      [204, 'network'],
      [206, 'network'],
    ] as const) {
      send(status, 'x');
      expect(await run('/a'), String(status)).toEqual({ ok: false, code });
    }
    expect(leftovers()).toEqual([]);
  });

  it('429 and a 503 that asks for a wait are "try later" with the wait, bounded; other 5xx stay network', async () => {
    const cases: [number, Record<string, string>, number][] = [
      [429, { 'retry-after': '7' }, 7000],
      [429, {}, 30_000],
      [429, { 'retry-after': '999999' }, 300_000],
      [429, { 'retry-after': '0' }, 1000],
      [429, { 'retry-after': 'soon' }, 30_000],
      [503, { 'retry-after': '3' }, 3000],
    ];
    for (const [status, headers, waitMs] of cases) {
      send(status, 'busy', headers);
      expect(await run('/a'), `${status} ${JSON.stringify(headers)}`).toEqual({
        ok: false,
        code: 'try_later',
        retryAfterMs: waitMs,
      });
    }
    send(503, 'down');
    expect(await run('/a')).toEqual({ ok: false, code: 'network' });
    // A date in the near future is a wait too.
    send(429, 'busy', { 'retry-after': new Date(Date.now() + 20_000).toUTCString() });
    const dated = await run('/a');
    expect(dated).toMatchObject({ ok: false, code: 'try_later' });
    const wait = (dated as { retryAfterMs: number }).retryAfterMs;
    expect(wait).toBeGreaterThanOrEqual(15_000);
    expect(wait).toBeLessThanOrEqual(21_000);
    expect(leftovers()).toEqual([]);
  });

  it('a folder that cannot be made on this machine is "local", not a failure of the source', async () => {
    expect(await run('/a', { tempRoot: join(tempRoot, 'no', 'such', 'folder') })).toEqual({
      ok: false,
      code: 'local',
    });
    expect(seen).toEqual([]);
  });

  it('a download that keeps trickling past the whole-download cap is a timeout, whatever the idle limit says', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      const timer = setInterval(() => res.write(Buffer.alloc(1)), 100);
      res.on('close', () => clearInterval(timer));
    };
    const started = Date.now();
    expect(await run('/a', { idleMs: 5000, totalMs: 700 })).toEqual({ ok: false, code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(leftovers()).toEqual([]);
  });

  it('a failure carries a code and nothing else: no key, no address, no text from the answer', async () => {
    send(500, `secret answer ${KEY}`);
    const result = await run('/a');
    expect(Object.keys(result).sort()).toEqual(['code', 'ok']);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('a body of exactly the limit is accepted and one byte more is not, with or without a declared length', async () => {
    send(200, Buffer.alloc(1000, 1), { 'content-length': '1000' });
    await discardDownload(ok(await run('/a', { maxBytes: 1000 })).path);
    send(200, Buffer.alloc(1001, 1), { 'content-length': '1001' });
    expect(await run('/a', { maxBytes: 1000 })).toEqual({ ok: false, code: 'too_large' });
    handler = (_req, res) => {
      res.writeHead(200); // chunked: no length
      res.write(Buffer.alloc(600, 1));
      res.end(Buffer.alloc(401, 1));
    };
    expect(await run('/a', { maxBytes: 1000 })).toEqual({ ok: false, code: 'too_large' });
    expect(leftovers()).toEqual([]);
  });

  it('a body longer than declared is cut at the limit and nothing is left on disk', async () => {
    const chunk = Buffer.alloc(64 * 1024, 7);
    let written = 0;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4' }); // chunked, endless
      const pump = () => {
        for (let i = 0; i < 4096; i++) {
          if (res.destroyed) return;
          written += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      pump();
    };
    const started = Date.now();
    expect(await run('/big', { maxBytes: 256 * 1024 })).toEqual({ ok: false, code: 'too_large' });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(written).toBeLessThan(256 * 1024 * 40);
    expect(leftovers()).toEqual([]);
  });

  it('a declared length over the limit is refused before a byte is read', async () => {
    let wrote = false;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': String(10 * 1024 * 1024) });
      res.write(Buffer.alloc(1024));
      wrote = true;
      setTimeout(() => res.destroy(), 200);
    };
    expect(await run('/a', { maxBytes: 1024 })).toEqual({ ok: false, code: 'too_large' });
    expect(wrote).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('a compressed answer is refused: the bytes counted and stored are the bytes received', async () => {
    send(200, Buffer.from([0x1f, 0x8b, 8, 0]), { 'content-encoding': 'gzip' });
    expect(await run('/a')).toEqual({ ok: false, code: 'network' });
    send(200, PNG, { 'content-encoding': 'identity' });
    await discardDownload(ok(await run('/a')).path);
  });

  it('a connection that breaks in the middle is a network error and leaves nothing', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': '5000' });
      res.write(Buffer.alloc(100));
      setTimeout(() => res.destroy(), 50);
    };
    expect(await run('/a')).toEqual({ ok: false, code: 'network' });
    expect(leftovers()).toEqual([]);
  });

  it('a server that sends nothing for the idle time is a timeout, however slow the rest would be', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(10));
      // then silence
    };
    const started = Date.now();
    expect(await run('/a', { idleMs: 300 })).toEqual({ ok: false, code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(leftovers()).toEqual([]);
  });

  it('a server that never answers is a timeout, and a slow body that keeps sending is not', async () => {
    handler = () => {};
    expect(await run('/a', { idleMs: 300, headerMs: 300 })).toEqual({ ok: false, code: 'timeout' });
    handler = (_req, res) => {
      res.writeHead(200);
      let n = 0;
      const timer = setInterval(() => {
        res.write(Buffer.alloc(10, n));
        if (++n === 8) {
          clearInterval(timer);
          res.end();
        }
      }, 100);
    };
    const result = ok(await run('/a', { idleMs: 400 }));
    expect(result.size).toBe(80);
    await discardDownload(result.path);
  });

  // ---- what is stored

  it('the file is written with mode 0600 in a private folder of its own, and discarding removes the folder', async () => {
    send(200, PNG);
    const result = ok(await run('/a.png'));
    expect(result.size).toBe(PNG.length);
    expect(readFileSync(result.path).equals(PNG)).toBe(true);
    expect(statSync(result.path).mode & 0o777).toBe(0o600);
    const folder = join(result.path, '..');
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(leftovers()).toHaveLength(1);
    await discardDownload(result.path);
    expect(existsSync(folder)).toBe(false);
    expect(leftovers()).toEqual([]);
    await discardDownload(result.path); // twice is fine
  });

  it('the type comes from the first bytes: a raster image is inline whatever the header says', async () => {
    send(200, PNG, { 'content-type': 'text/html' });
    const png = ok(await run('/photo'));
    expect(png).toMatchObject({ contentType: 'image/png', inline: true });
    await discardDownload(png.path);
  });

  it('HTML named x.png: octet-stream, not inline', async () => {
    send(200, '<!doctype html><script>alert(1)</script>', { 'content-type': 'image/png' });
    const result = ok(await run('/x.png'));
    expect(result).toMatchObject({
      contentType: 'application/octet-stream',
      inline: false,
      fileName: 'x.png',
    });
    await discardDownload(result.path);
  });

  it('svg: not inline; a pdf and a text file are stored as octet-stream too', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    for (const [body, type] of [
      [svg, 'image/svg+xml'],
      [PDF, 'application/pdf'],
      ['hello', 'text/plain'],
      [Buffer.alloc(0), 'image/png'],
    ] as const) {
      send(200, body, { 'content-type': type });
      const result = ok(await run('/f'));
      expect(result, type).toMatchObject({
        contentType: 'application/octet-stream',
        inline: false,
      });
      await discardDownload(result.path);
    }
  });

  it('the name comes from Content-Disposition, else from the last path segment, and is cleaned', async () => {
    const cases: [Record<string, string>, string, string][] = [
      [
        { 'content-disposition': 'attachment; filename="report final.pdf"' },
        '/x/y.bin',
        'report final.pdf',
      ],
      [
        { 'content-disposition': "attachment; filename*=UTF-8''%E2%82%AC%20note.txt" },
        '/x',
        '€ note.txt',
      ],
      [
        { 'content-disposition': 'attachment; filename="a.txt"; filename*=UTF-8\'\'b.txt' },
        '/x',
        'b.txt',
      ],
      [{ 'content-disposition': 'attachment; filename="../../etc/passwd"' }, '/x', 'passwd'],
      [
        { 'content-disposition': "attachment; filename*=UTF-8''evil%E2%80%AEgnp.exe" },
        '/x',
        'evilgnp.exe',
      ],
      [
        { 'content-disposition': "attachment; filename*=UTF-8''%ZZ.txt" },
        '/dir/My%20File.png',
        'My File.png',
      ],
      [{}, '/uploads/org/My%20File.png?token=1', 'My File.png'],
      [{}, '/', 'file'],
      [{ 'content-disposition': 'attachment' }, '/%2e%2e%2f%2e%2e%2fsecret.txt', 'secret.txt'],
    ];
    for (const [headers, path, expected] of cases) {
      send(200, 'data', headers);
      const result = ok(await run(path));
      expect(result.fileName, path).toBe(expected);
      await discardDownload(result.path);
    }
  });

  // ---- stopping

  it('aborts within one second of the signal, and leaves nothing', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(1000));
    };
    const controller = new AbortController();
    const pending = run('/a', { signal: controller.signal, idleMs: 30_000 });
    pending.catch(() => {});
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const at = Date.now();
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(Date.now() - at).toBeLessThan(1000);
    expect(leftovers()).toEqual([]);
  });

  it('a signal that is already aborted makes no request and no folder', async () => {
    const request = vi.spyOn(https, 'request');
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(run('/a', { signal: controller.signal })).rejects.toThrow('stopped');
    expect(request).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });

  it('a process that exits takes its folders with it', async () => {
    send(200, PNG);
    const finished = ok(await run('/a.png'));
    handler = (_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(100));
    };
    const controller = new AbortController();
    const pending = run('/b', { idleMs: 30_000, signal: controller.signal });
    pending.catch(() => {});
    // The server has the request: the folder was made and is tracked by then.
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    removeActiveDownloadsSync();
    expect(leftovers()).toEqual([]);
    expect(existsSync(finished.path)).toBe(false);
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
  });

  it('folders a killed process left are swept, and only old ones', async () => {
    const { mkdirSync, utimesSync, writeFileSync } = await import('node:fs');
    const old = join(tempRoot, 'torch-import-old');
    const fresh = join(tempRoot, 'torch-import-fresh');
    const other = join(tempRoot, 'something-else');
    for (const dir of [old, fresh, other]) {
      mkdirSync(dir);
      writeFileSync(join(dir, 'file'), 'x');
    }
    const longAgo = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(old, longAgo, longAgo);
    utimesSync(other, longAgo, longAgo);

    await sweepStaleDownloads(tempRoot, 86_400_000);

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});

describe('downloadFile against the stand-in of the source', () => {
  const { key, cert } = makeSelfSignedCertificate([FILES]);
  let fake: FakeLinear;
  let tempRoot = '';
  const toLoopback: LookupFunction = (_host, _options, callback) =>
    callback(null, [{ address: '127.0.0.1', family: 4 }]);
  const http = (): ImportHttp => ({
    apiUrl: fake.url,
    fileHosts: [FILES],
    localTest: { ca: cert, lookup: toLoopback, port: fake.filesPort, hosts: [FILES] },
  });
  const get = (name: string, over: Partial<DownloadInput> = {}) =>
    downloadFile({
      http: http(),
      key: fake.keys.owner,
      url: `https://${FILES}/${name}`,
      maxBytes: 10 * 1024 * 1024,
      tempRoot,
      ...over,
    });

  beforeAll(async () => {
    fake = await startFakeLinear(smallWorld(), {}, { filesTls: { key, cert } });
  });
  afterAll(async () => {
    await fake.stop();
  });
  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'download-world-'));
  });
  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('every kind of file of the small world is stored for what its bytes are', async () => {
    const expected: Record<string, [string, boolean]> = {
      'pixel.png': ['image/png', true],
      'logo.svg': ['application/octet-stream', false],
      'spec.pdf': ['application/octet-stream', false],
      'x.png': ['application/octet-stream', false],
    };
    for (const [name, [contentType, inline]] of Object.entries(expected)) {
      const result = await get(name);
      expect(result, name).toMatchObject({ ok: true, fileName: name, contentType, inline });
      if (result.ok) await discardDownload(result.path);
    }
    expect(fake.fileRequests.every((r) => r.headers.authorization === fake.keys.owner)).toBe(true);
  });

  it('a file that is gone, a key that is refused and a file that is too large', async () => {
    expect(await get('gone.png')).toEqual({ ok: false, code: 'not_found' });
    expect(await get('nothing-here.png')).toEqual({ ok: false, code: 'not_found' });
    expect(await get('pixel.png', { key: 'not-a-key' })).toEqual({ ok: false, code: 'forbidden' });
    expect(await get('demo.mp4', { maxBytes: 10 * 1024 * 1024 })).toEqual({
      ok: false,
      code: 'too_large',
    });
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it('a file of 30 MB under the limit is stored whole', async () => {
    const result = await get('demo.mp4', { maxBytes: 64 * 1024 * 1024 });
    expect(result).toMatchObject({ ok: true, size: 30 * 1024 * 1024, inline: false });
    if (result.ok) await discardDownload(result.path);
  });
});
