// The one connection to the instance. The token is added in one place, to requests for one address: whatever else asks
// this module's fetch to go somewhere is refused, and no redirect is followed. Nothing an error holds (an address, a
// header, the text of an answer) is passed on.
import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport,
  type Tool,
} from '@modelcontextprotocol/client';
import { SERVER_VERSION } from '@torch/mcp';
import packageJson from '../package.json' with { type: 'json' };
import type { CompanionConfig } from './config.ts';

export const COMPANION_VERSION: string = packageJson.version;
/** The name of the command, as the package declares it. */
export const PROGRAM = Object.keys(packageJson.bin)[0] as string;

/** A failure whose message is safe to show: it holds nothing of the request or of the answer. */
export class RemoteError extends Error {}

/** What to say when the instance serves another version than the one this was built for; never a refusal. */
export function versionNote(served: string, serverUrl: string): string | null {
  if (served === SERVER_VERSION) return null;
  const shown = /^[0-9A-Za-z.+-]{1,32}$/.test(served) ? served : 'unknown';
  return `the instance is version ${shown}, this companion was built for ${SERVER_VERSION}: install it again from ${serverUrl}/mcp/companion.tgz`;
}

export type RemoteClient = {
  title: string;
  version: string;
  instructions: string;
  listTools(): Promise<Tool[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs: number },
  ): Promise<CallToolResult>;
  close(): Promise<void>;
};

const REFUSED_TOKEN =
  'The instance refused the token. Create a new personal token and set COMPANION_TOKEN.';
const NO_ANSWER = 'The instance did not answer as expected. Check the address and try again.';

export async function connectRemote(
  config: CompanionConfig,
  deps: { fetch?: typeof fetch } = {},
): Promise<RemoteClient> {
  const fetching = deps.fetch ?? fetch;
  const endpoint = new URL('/mcp', config.serverUrl);
  let status = 0;

  const toTheInstance = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.href !== endpoint.href) throw new RemoteError('Refused: not the configured instance.');
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${config.token}`);
    const response = await fetching(url, { ...init, headers, redirect: 'error' });
    status = response.status;
    return response;
  };

  const failure = () => new RemoteError(status === 401 ? REFUSED_TOKEN : NO_ANSWER);
  async function guarded<T>(run: () => Promise<T>): Promise<T> {
    status = 0;
    try {
      return await run();
    } catch {
      throw failure();
    }
  }

  const client = new Client(
    { name: PROGRAM, version: COMPANION_VERSION },
    { versionNegotiation: { mode: 'auto' } },
  );
  await guarded(() =>
    client.connect(new StreamableHTTPClientTransport(endpoint, { fetch: toTheInstance })),
  );
  const server = client.getServerVersion();
  if (!server) throw failure();

  return {
    title: server.title ?? server.name,
    version: server.version,
    instructions: client.getInstructions() ?? '',
    listTools: () => guarded(async () => (await client.listTools()).tools),
    callTool: (name, args, options) =>
      guarded(() =>
        client.callTool(
          { name, arguments: args },
          options ? { timeout: options.timeoutMs } : undefined,
        ),
      ),
    close: () => client.close(),
  };
}
