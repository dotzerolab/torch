// The upload line a tool hands to a client. It is typed into a shell on the person's own machine, so every value in it
// comes from somebody (the storage, the path a client names): none may be read as shell syntax, as a curl form
// instruction (`@file`, `<file`, `;type=`, `,`) or as an option. The tests run the produced line through a real shell
// and a real curl against a local server.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UploadRequest } from '../../files/storage.ts';
import { shellQuote, uploadCurlLine } from './handoffs-curl.ts';

type Received = {
  method: string;
  fields: Record<string, string>;
  file: { name: string; text: string } | null;
};

let server: Server;
let base = '';
let work = '';
const received: Received[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'torch-curl-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const type = req.headers['content-type'] ?? '';
      const entry: Received = { method: req.method ?? '', fields: {}, file: null };
      if (type.startsWith('multipart/form-data')) {
        const form = await new Response(body, { headers: { 'content-type': type } }).formData();
        for (const [name, value] of form.entries()) {
          if (typeof value === 'string') entry.fields[name] = value;
          else entry.file = { name: value.name, text: await value.text() };
        }
      } else {
        entry.fields = Object.fromEntries(
          Object.entries(req.headers).filter(([name]) => name.startsWith('x-')) as [
            string,
            string,
          ][],
        );
        entry.file = { name: '', text: body.toString('utf8') };
      }
      received.push(entry);
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${address.port}/upload`;
});

afterAll(async () => {
  await new Promise((done) => server.close(done));
  await rm(work, { recursive: true, force: true });
});

function run(line: string): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile('/bin/sh', ['-c', line], { cwd: work, timeout: 20_000 }, (error, _out, stderr) => {
      done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr });
    });
  });
}

async function fileAt(path: string, text: string) {
  const full = join(work, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, text);
}

const post = (fields: Record<string, string> = {}): UploadRequest => ({
  url: base,
  method: 'POST',
  fields,
});

describe('shellQuote', () => {
  it('wraps in single quotes and closes and reopens them around a single quote', () => {
    expect(shellQuote('plain')).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote('')).toBe("''");
  });
});

describe('the curl line, built', () => {
  it('has the shape of one curl, one form-string per field, the file last and quoted', () => {
    const line = uploadCurlLine(
      post({ key: 'k1', 'Content-Type': 'application/octet-stream' }),
      'docs/a.txt',
    );
    expect(line).toBe(
      `curl -sS --globoff --url ${shellQuote(base)} --form-string 'key=k1' --form-string 'Content-Type=application/octet-stream' -F 'file=@"./docs/a.txt"'`,
    );
  });

  it('never uses -F for a field and never leaves a value unquoted', () => {
    const line = uploadCurlLine(
      post({ a: '@/etc/hostname', b: '<x', c: 'x;type=text/html' }),
      'f.txt',
    );
    expect(line.match(/ -F /g)).toHaveLength(1);
    expect(line).toContain("--form-string 'a=@/etc/hostname'");
    expect(line).toContain("--form-string 'b=<x'");
  });

  it('refuses a field name that could carry syntax', () => {
    for (const name of ['', 'a=b', 'a b', 'a;b', "a'b", '-x', '@x', 'a\nb']) {
      expect(() => uploadCurlLine(post({ [name]: 'v' }), 'f.txt'), name).toThrow();
    }
  });

  it('puts ./ before the path, so a name that starts with a dash is a file and "-" is not the standard input', () => {
    expect(uploadCurlLine(post(), '-')).toContain(`-F 'file=@"./-"'`);
    expect(uploadCurlLine(post(), '-rf')).toContain(`-F 'file=@"./-rf"'`);
  });

  it('escapes a backslash and a double quote inside the curl quotes, then shell-quotes the whole', () => {
    expect(uploadCurlLine(post(), 'a"b')).toContain(`-F 'file=@"./a\\"b"'`);
    expect(uploadCurlLine(post(), 'a\\b')).toContain(`-F 'file=@"./a\\\\b"'`);
    expect(uploadCurlLine(post(), "it's")).toContain(`-F 'file=@"./it'\\''s"'`);
  });

  it('a PUT request is a --data-binary with its headers, quoted', () => {
    const line = uploadCurlLine(
      { url: base, method: 'PUT', headers: { 'x-one': "a'b", 'x-two': '@file' } },
      'f.txt',
    );
    expect(line).toBe(
      `curl -sS --globoff -X PUT --url ${shellQuote(base)} -H 'x-one: a'\\''b' -H 'x-two: @file' --data-binary '@./f.txt'`,
    );
  });
});

describe('the curl line, run by a real shell and a real curl', () => {
  const hostile = [
    'plain/name.txt',
    'semi;type=text/html.txt',
    'semi;filename=other.txt',
    'comma,name.txt',
    'quo"te.txt',
    "apos'trophe.txt",
    'sp ace.txt',
    '-dash.txt',
    '-',
    'dir with space/it\'s;type=x,"q".txt',
    '$(touch pwned-a).txt',
    '`touch pwned-b`.txt',
    '{a,b}.txt',
    '[1-2].txt',
  ];

  for (const path of hostile) {
    it(`sends the one file named ${JSON.stringify(path)} and nothing else`, async () => {
      await fileAt(path, `content of ${path}`);
      await writeFile(join(work, 'other-secret.txt'), 'must never be sent');
      received.length = 0;

      const done = await run(uploadCurlLine(post({ key: 'staging/1' }), path));

      expect(done.stderr).toBe('');
      expect(done.code).toBe(0);
      expect(received).toHaveLength(1);
      expect(received[0]?.fields).toEqual({ key: 'staging/1' });
      expect(received[0]?.file?.text).toBe(`content of ${path}`);
      expect(received[0]?.file?.name).toBe(path.slice(path.lastIndexOf('/') + 1));
    });
  }

  it('a field value that starts with @ or < is sent as that text, never as a file read', async () => {
    await writeFile(join(work, 'secret.txt'), 'SECRET-CONTENT');
    await fileAt('up.txt', 'the upload');
    received.length = 0;
    const fields = {
      policy: `@${join(work, 'secret.txt')}`,
      'x-amz-meta-a': `<${join(work, 'secret.txt')}`,
      'x-amz-meta-b': 'v;type=text/html',
      'x-amz-meta-c': 'a,b "c" \'d\' $(touch pwned-c) `touch pwned-d`',
      'x-amz-meta-d': 'two\nlines',
    };

    const done = await run(uploadCurlLine(post(fields), 'up.txt'));

    expect(done.code).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]?.fields).toEqual(fields);
    expect(JSON.stringify(received)).not.toContain('SECRET-CONTENT');
    expect(received[0]?.file?.text).toBe('the upload');
  });

  it('the file part is the last one, as the storage requires', async () => {
    await fileAt('last.txt', 'x');
    const line = uploadCurlLine(post({ a: '1', b: '2' }), 'last.txt');
    expect(line.lastIndexOf('-F ')).toBeGreaterThan(line.lastIndexOf('--form-string'));
  });

  it('a PUT line sends the file as the body with the headers', async () => {
    await fileAt('put me.txt', 'put body');
    received.length = 0;

    const done = await run(
      uploadCurlLine({ url: base, method: 'PUT', headers: { 'x-meta': "it's" } }, 'put me.txt'),
    );

    expect(done.code).toBe(0);
    expect(received[0]).toMatchObject({ method: 'PUT', fields: { 'x-meta': "it's" } });
    expect(received[0]?.file?.text).toBe('put body');
  });

  it('nothing was executed by the shell', async () => {
    for (const name of ['pwned-a', 'pwned-b', 'pwned-c', 'pwned-d']) {
      await expect(readFile(join(work, name)), name).rejects.toThrow();
    }
  });
});
