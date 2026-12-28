// The companion's tests talk to the real app, in memory: the server's handoff world (its database, its people, their
// tokens, a storage that lives in memory) behind one `fetch` that also plays the storage. Every request the companion
// makes goes through that `fetch` and is written down.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { Db } from '../../../../apps/server/src/db.ts';
import type { Who } from '../../../../apps/server/src/test/issue-helpers.ts';
import { handoffWorld, OCTET } from '../../../../apps/server/src/test/mcp-handoff-world.ts';
import type { CompanionConfig } from '../config.ts';
import { connectRemote } from '../remote.ts';
import { createCompanionServer } from '../server.ts';

export const SERVER = 'https://app.example.test';
export const STORAGE = 'https://storage.example.test';

export type Sent = {
  url: string;
  method: string;
  redirect: RequestInit['redirect'];
  headers: Headers;
};

export type Around = (request: Request, pass: () => Promise<Response>) => Promise<Response>;

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function companionWorld(db: Db) {
  const world = await handoffWorld(db);
  const sent: Sent[] = [];
  const closers: (() => Promise<void>)[] = [];
  /** A test replaces this to change what one request answers. */
  const hooks: { around: Around } = { around: (_request, pass) => pass() };

  async function storage(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/upload') {
      const form = await request.formData();
      const file = form.get('file') as File;
      const bytes = new Uint8Array(await file.arrayBuffer());
      world.storage.put(String(form.get('key')), bytes, OCTET);
      return new Response(null, { status: 204 });
    }
    const key = decodeURIComponent(url.pathname.slice(1));
    const found = await world.storage.head(key);
    if (!found) return new Response('missing', { status: 404 });
    return new Response(await world.storage.readStart(key, found.size));
  }

  const fetching = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push({
      url: request.url,
      method: request.method,
      redirect: init?.redirect,
      headers: new Headers(request.headers),
    });
    const { origin } = new URL(request.url);
    return hooks.around(request, async () => {
      if (origin === SERVER) return world.t.app.fetch(request);
      if (origin === STORAGE) return storage(request);
      throw new Error('no such host');
    });
  }) as typeof fetch;

  const config = (who: Who, more: Partial<CompanionConfig> = {}): CompanionConfig => ({
    serverUrl: SERVER,
    token: world.seeded.people[who].secret,
    roots: [],
    saveDir: null,
    saveDirAsGiven: null,
    notes: [],
    ...more,
  });

  /** A client talking to a companion of `who`, the way an application on the person's computer does. */
  async function companion(who: Who, more: Partial<CompanionConfig> = {}) {
    const settings = config(who, more);
    const remote = await connectRemote(settings, { fetch: fetching });
    const server = createCompanionServer(remote, settings, { fetch: fetching });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await server.connect(far);
    const client = new Client({ name: 'Example client', version: '1.0.0' });
    await client.connect(near);
    closers.push(async () => {
      await client.close();
      await server.close();
      await remote.close();
    });

    async function call(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args });
      const block = result.content.find((entry) => entry.type === 'text');
      const data = (result.structuredContent ??
        (block && block.type === 'text' ? parsed(block.text) : null)) as unknown;
      // biome-ignore lint/suspicious/noExplicitAny: a test reads fields of an answer it has just shaped.
      return { isError: result.isError === true, data: data as any, raw: JSON.stringify(result) };
    }

    return { client, call, remote, config: settings };
  }

  async function close() {
    for (const closer of closers.splice(0)) await closer();
    await world.close();
  }

  return { ...world, sent, hooks, fetching, config, companion, close };
}
export type CompanionWorld = Awaited<ReturnType<typeof companionWorld>>;
