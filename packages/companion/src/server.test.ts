import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectMcp, makeMcpToken } from '../../../apps/server/src/test/mcp.ts';
import { useSharedDatabase } from '../../../apps/server/src/test/shared-database.ts';
import { generateSecret } from '../../../apps/server/src/tokens/format.ts';
import { connectRemote, RemoteError } from './remote.ts';
import { type CompanionWorld, companionWorld, SERVER } from './test/world.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[companion/server.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

const https: HttpServer[] = [];
afterEach(async () => {
  for (const server of https.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/** A real server on this computer that records what reaches it. */
async function loopback(answer: (request: IncomingMessage) => [number, Record<string, string>]) {
  const seen: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    seen.push(request);
    request.resume();
    request.on('end', () => {
      const [status, headers] = answer(request);
      response.writeHead(status, headers).end();
    });
  });
  https.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

const settingsFor = (serverUrl: string, token: string) => ({
  serverUrl,
  token,
  roots: [],
  saveDir: null,
  saveDirAsGiven: null,
  notes: [],
});

describe('the token and the address', () => {
  it('a redirect from the instance is not followed: the other host hears nothing', async () => {
    const other = await loopback(() => [200, {}]);
    const instance = await loopback(() => [307, { location: `${other.url}/mcp` }]);
    const token = generateSecret('personal').secret;

    const failure = await connectRemote(settingsFor(instance.url, token)).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(RemoteError);
    expect((failure as Error).message).not.toContain(token);
    expect(instance.seen.length).toBeGreaterThan(0);
    expect(instance.seen.every((request) => request.url === '/mcp')).toBe(true);
    expect(other.seen).toEqual([]);
  });

  it('a refused token is said without repeating it', async () => {
    const instance = await loopback(() => [401, {}]);
    const token = generateSecret('personal').secret;

    const failure = await connectRemote(settingsFor(instance.url, token)).catch(
      (error: unknown) => error as Error,
    );

    expect((failure as Error).message).toContain('token');
    expect((failure as Error).message).not.toContain(token);
  });

  it('an instance that does not answer is said without repeating the token', async () => {
    const token = generateSecret('personal').secret;
    const failure = await connectRemote(settingsFor('http://127.0.0.1:1', token)).catch(
      (error: unknown) => error as Error,
    );
    expect(failure).toBeInstanceOf(RemoteError);
    expect((failure as Error).message).not.toContain(token);
  });
});

describe.skipIf(!databaseUrl)('the companion in front of the instance', () => {
  const getDb = useSharedDatabase();
  const worlds: CompanionWorld[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
  });
  async function world() {
    const w = await companionWorld(getDb());
    worlds.push(w);
    return w;
  }

  const CHANGED = new Set(['handoff_send', 'handoff_get']);

  it('lists the remote tools with the same annotations, and the others exactly as they are', async () => {
    const w = await world();
    const direct = await connectMcp(w.t.app, w.seeded.people.member.secret);
    const theirs = (await direct.listTools()).tools;
    const { client } = await w.companion('member');

    const ours = (await client.listTools()).tools;

    expect(ours.map((tool) => tool.name)).toEqual(theirs.map((tool) => tool.name));
    for (const tool of theirs) {
      const mine = ours.find((entry) => entry.name === tool.name);
      expect(mine?.annotations).toEqual(tool.annotations);
      expect(mine?.title).toEqual(tool.title);
      if (!CHANGED.has(tool.name)) expect(mine).toEqual(tool);
    }
    await direct.close();
  });

  it('lists only what the token may do', async () => {
    const w = await world();
    const { client } = await w.companion('member', {
      token: await makeMcpToken(w.db, { member: 'member', scopes: ['read'], workspace: w.f }),
    });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('me');
    expect(names).not.toContain('handoff_send');
    expect(names).not.toContain('handoff_get');
  });

  it('names itself after the instance, and adds one paragraph about local files', async () => {
    const w = await world();
    const direct = await connectMcp(w.t.app, w.seeded.people.member.secret);
    const { client } = await w.companion('member', {
      roots: ['/work/one', '/work/two'],
      saveDir: '/work/in',
    });

    expect(client.getServerVersion()).toMatchObject({
      name: 'acme-tasks-local',
      title: 'Acme Tasks local',
    });
    expect(client.getInstructions()).toBe(
      `${direct.getInstructions()}\nThis local companion can attach files from the folders it was allowed to read (/work/one, /work/two) with handoff_send files, and save handoff_get packages into /work/in with save_to. Ask the person before sending local files. A send that names a folder answers with the list of its files and sends nothing: show the person the whole list, wait for their yes, then call again with the same arguments and the files_confirm it gave.`,
    );
    await direct.close();
  });

  it('says so when there is no folder to read or to save into', async () => {
    const w = await world();
    const { client } = await w.companion('member');
    expect(client.getInstructions()).toContain('none yet: add one with --root');
    expect(client.getInstructions()).toContain('none yet: add one with --save-dir');
  });

  it('forwards a call and its answer', async () => {
    const w = await world();
    const { call } = await w.companion('member');
    const answer = await call('me');
    expect(answer).toMatchObject({ isError: false });
    expect(answer.data).toEqual((await w.call('member', 'me')).data);
  });

  it('a remote tool error is forwarded as isError', async () => {
    const w = await world();
    const { call } = await w.companion('member');
    const answer = await call('handoff_get', { handoff: 'H-999999' });
    expect(answer.isError).toBe(true);
    expect(answer.data).toMatchObject({ error: 'not_found' });
  });

  it('the token goes to the configured /mcp only, and every request refuses a redirect', async () => {
    const w = await world();
    const { call, client, config } = await w.companion('member');
    await client.listTools();
    await call('me');

    expect(w.sent.length).toBeGreaterThan(0);
    for (const request of w.sent) {
      expect(request.url).toBe(`${SERVER}/mcp`);
      expect(request.redirect).toBe('error');
      expect(request.headers.get('authorization')).toBe(`Bearer ${config.token}`);
    }
  });

  it('a call that cannot reach the instance is a tool error with no detail of the request', async () => {
    const w = await world();
    const { call, config } = await w.companion('member');
    w.hooks.around = async () => {
      throw new TypeError(`fetch failed for ${SERVER}/mcp?secret=abc ${config.token}`);
    };

    const answer = await call('me');

    expect(answer.isError).toBe(true);
    expect(answer.raw).not.toContain(config.token);
    expect(answer.raw).not.toContain('secret=abc');
  });
});
