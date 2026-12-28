// One file to the storage, as the form the instance signed. The bytes come from the open file handle and from nowhere
// else; exactly the declared number is sent. The request carries no token and follows no redirect.
import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { LocalRefusal } from './local-files.ts';
import { transferUrl } from './urls.ts';

export type Upload = {
  url: string;
  method: 'POST' | 'PUT';
  fields?: Record<string, string> | undefined;
  headers?: Record<string, string> | undefined;
};

const FIELD = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CHUNK = 65_536;

export type UploadInput = {
  upload: Upload;
  instance: string;
  handle: FileHandle;
  size: number;
  /** The companion's own token: a file that holds it is not sent. */
  token: string;
};

/** The parts of the form around the file's bytes. */
function frame(fields: Record<string, string>) {
  const boundary = `----companion-${randomBytes(16).toString('hex')}`;
  const part = (disposition: string, rest: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\n${rest}`;
  const head = Object.entries(fields).map(([name, value]) => {
    if (!FIELD.test(name) || /[\r\n\0]/.test(value)) {
      throw new LocalRefusal('the instance gave an upload form that cannot be used');
    }
    return part(`name="${name}"`, `\r\n${value}\r\n`);
  });
  // The storage takes the object's name from the fields; the part's own file name says nothing.
  head.push(part('name="file"; filename="file"', 'Content-Type: application/octet-stream\r\n\r\n'));
  return {
    type: `multipart/form-data; boundary=${boundary}`,
    head: Buffer.from(head.join('')),
    tail: Buffer.from(`\r\n--${boundary}--\r\n`),
  };
}

export async function uploadFile(
  fetching: typeof fetch,
  { upload, instance, handle, size, token }: UploadInput,
): Promise<void> {
  const url = transferUrl(upload.url, instance);
  if (!url) throw new LocalRefusal('the instance gave an upload address that is not https');
  if (upload.method !== 'POST') {
    throw new LocalRefusal('the instance asked for an upload that is not a form post');
  }
  const { type, head, tail } = frame(upload.fields ?? {});
  const changed = new LocalRefusal('the file changed while it was being sent');
  let refusal: LocalRefusal | undefined;
  const stop = (why: LocalRefusal) => {
    refusal = why;
    return why;
  };

  async function* body(): AsyncGenerator<Uint8Array> {
    yield head;
    const secret = Buffer.from(token);
    // The end of what was read waits for the next read: a token that straddles two reads must not leave half first.
    const kept = secret.length - 1;
    let held = Buffer.alloc(0);
    for (let position = 0; position < size; ) {
      const buffer = Buffer.alloc(Math.min(CHUNK, size - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) throw stop(changed);
      position += bytesRead;
      const seen = Buffer.concat([held, buffer.subarray(0, bytesRead)]);
      if (seen.includes(secret)) {
        throw stop(new LocalRefusal('refused: the file holds the token of this companion'));
      }
      const ready = Math.max(0, seen.length - kept);
      held = seen.subarray(ready);
      if (ready > 0) yield seen.subarray(0, ready);
    }
    const more = await handle.read(Buffer.alloc(1), 0, 1, size);
    if (more.bytesRead > 0 || (await handle.stat()).size !== size) throw stop(changed);
    if (held.length > 0) yield held;
    yield tail;
  }

  let response: Response;
  try {
    response = await fetching(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': type,
        'content-length': String(head.length + size + tail.length),
      },
      body: ReadableStream.from(body()),
      duplex: 'half',
    } as RequestInit);
  } catch {
    throw refusal ?? new LocalRefusal('the storage could not be reached, or did not take the file');
  }
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok)
    throw new LocalRefusal(`the storage refused the file (HTTP ${response.status})`);
}
