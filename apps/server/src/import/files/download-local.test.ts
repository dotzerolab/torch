// A write that fails on this machine (disk full, no permission) is not the source's fault: its own code, and nothing left.
import { readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeSelfSignedCertificate } from '../../oauth/test-tls.ts';
import type { ImportHttp } from '../phase.ts';

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    createWriteStream: () =>
      new Writable({
        write(_chunk, _encoding, done) {
          done(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
        },
      }),
  };
});

const { downloadFile } = await import('./download.ts');

const NAME = 'uploads.linear.app';

describe('downloadFile when the disk fails', () => {
  const { key, cert } = makeSelfSignedCertificate([NAME]);
  const server = https.createServer({ key, cert }, (_req, res) => {
    res.writeHead(200);
    res.end(Buffer.alloc(100_000, 1));
  });
  let port = 0;
  let tempRoot = '';
  const lookup: LookupFunction = (_host, _options, callback) =>
    callback(null, [{ address: '127.0.0.1', family: 4 }]);

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    tempRoot = await mkdtemp(join(tmpdir(), 'download-local-'));
  });
  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('a full disk is "local", and the folder is gone', async () => {
    const http: ImportHttp = {
      apiUrl: 'https://api.example.test/graphql',
      fileHosts: [NAME],
      localTest: { ca: cert, lookup, port, hosts: [NAME] },
    };
    const result = await downloadFile({
      http,
      key: 'k',
      url: `https://${NAME}/a`,
      maxBytes: 1_000_000,
      tempRoot,
    });
    expect(result).toEqual({ ok: false, code: 'local' });
    expect(readdirSync(tempRoot)).toEqual([]);
  });
});
